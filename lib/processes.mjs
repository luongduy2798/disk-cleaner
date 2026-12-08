import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { UserError, runCommand } from './cleaner.mjs';

// Thành phần của macOS: chỉ xem, không cho dừng.
const systemRoots = ['/System', '/usr/libexec', '/usr/sbin', '/usr/bin', '/sbin', '/bin', '/Library/Apple', '/Library/Developer/CommandLineTools'];

function insidePath(target, root) {
  return target === root || target.startsWith(`${root}/`);
}

// "9484M", "1.2G+", "12K-" → byte.
export function parseMemory(text) {
  const match = /^([\d.]+)([BKMGT])?[+-]?$/.exec(text || '');
  if (!match) return null;
  const power = { B: 0, K: 1, M: 2, G: 3, T: 4 }[match[2] || 'B'];
  return Math.round(Number(match[1]) * 1024 ** power);
}

// pid ppid uid rss %cpu lstart(5 cột) comm
export function parsePs(output) {
  const processes = [];
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.+)$/.exec(line);
    if (!match) continue;
    processes.push({ pid: Number(match[1]), ppid: Number(match[2]), uid: Number(match[3]), rss: Number(match[4]) * 1024, cpu: Number(match[5]), started: match[6].replace(/\s+/g, ' '), executable: match[7].trim() });
  }
  return processes;
}

export function parseTop(output) {
  const memory = new Map();
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\S+)\s*$/.exec(line);
    if (match) memory.set(Number(match[1]), parseMemory(match[2]));
  }
  return memory;
}

// Gói .app ngoài cùng chứa file chạy, ví dụ "/Applications/Visual Studio Code.app".
export function appBundleOf(executable) {
  const index = executable.indexOf('.app/');
  return index === -1 ? null : executable.slice(0, index + 4);
}

export function parseLaunchctlList(output) {
  const services = new Map();
  for (const line of output.split('\n').slice(1)) {
    const [pid, status, label] = line.split('\t');
    if (label) services.set(label, { pid: /^\d+$/.test(pid) ? Number(pid) : null, status: /^-?\d+$/.test(status) ? Number(status) : null });
  }
  return services;
}

export function parseDisabled(output) {
  const disabled = new Map();
  for (const match of output.matchAll(/"([^"]+)"\s*=>\s*(\w+)/g)) disabled.set(match[1], match[2] === 'disabled' || match[2] === 'true');
  return disabled;
}

function describeSchedule(plist) {
  const parts = [];
  if (plist.RunAtLoad) parts.push('Tự chạy khi đăng nhập');
  if (plist.KeepAlive) parts.push('Tự bật lại khi bị tắt');
  if (Number.isFinite(plist.StartInterval)) parts.push(`Chạy định kỳ mỗi ${Math.round(plist.StartInterval / 60) || 1} phút`);
  if (plist.StartCalendarInterval) parts.push('Chạy theo lịch');
  if (plist.WatchPaths || plist.QueueDirectories) parts.push('Chạy khi thư mục thay đổi');
  return parts.length ? parts.join(' · ') : 'Chỉ chạy khi được gọi';
}

export class ProcessManager {
  constructor({ home = os.homedir(), uid = process.getuid(), selfPid = process.pid, command = runCommand, kill = process.kill.bind(process), io = fs } = {}) {
    Object.assign(this, { home, uid, selfPid, command, kill, io });
    this.snapshot = new Map();
    this.services = new Map();
  }

  async processes() {
    const [psOutput, topOutput, argsOutput] = await Promise.all([
      this.command('/bin/ps', ['-axww', '-o', 'pid=,ppid=,uid=,rss=,%cpu=,lstart=,comm=']),
      this.command('/usr/bin/top', ['-l', '1', '-stats', 'pid,mem'], { timeout: 20000 }).catch(() => ''),
      this.command('/bin/ps', ['-axww', '-o', 'pid=,args=']).catch(() => ''),
    ]);
    const list = parsePs(psOutput);
    const footprint = parseTop(topOutput);
    const args = new Map([...argsOutput.matchAll(/^\s*(\d+) (.*)$/gm)].map((match) => [Number(match[1]), match[2]]));
    for (const item of list) {
      item.memory = footprint.get(item.pid) ?? item.rss;
      item.args = args.get(item.pid) || '';
    }
    return list;
  }

  // Tiến trình của công cụ này và các tiến trình cha (terminal, VS Code…): dừng sẽ tắt luôn công cụ.
  ancestry(list) {
    const byPid = new Map(list.map((item) => [item.pid, item]));
    const chain = new Set();
    for (let pid = this.selfPid; pid > 1 && !chain.has(pid); pid = byPid.get(pid)?.ppid ?? 0) chain.add(pid);
    return chain;
  }

  protection(group, chain) {
    if (group.members.some((item) => item.uid !== this.uid)) return 'Thuộc hệ thống hoặc tài khoản khác, chỉ xem được.';
    if (systemRoots.some((root) => insidePath(group.path, root))) return 'Thành phần của macOS, chỉ xem được. Dừng có thể làm máy lỗi.';
    if (group.members.some((item) => chain.has(item.pid))) return 'Đang chạy chính công cụ này (hoặc ứng dụng chứa nó). Dừng sẽ tắt luôn công cụ.';
    return null;
  }

  async listProcesses({ includeSystem = false } = {}) {
    const [list, services, memory] = await Promise.all([this.processes(), this.launchServices().catch(() => new Map()), this.memory()]);
    const chain = this.ancestry(list);
    // Nhãn "application.*" là app thường do macOS gắn vào launchd, không phải dịch vụ nền.
    const servicePids = new Map([...services].filter(([label, value]) => value.pid && !label.startsWith('application.')).map(([label, value]) => [value.pid, label]));
    const groups = new Map();
    for (const item of list) {
      const app = appBundleOf(item.executable);
      const key = app || item.executable;
      if (!groups.has(key)) groups.set(key, { key, path: key, name: app ? path.basename(app, '.app') : path.basename(item.executable), kind: app ? 'app' : 'process', members: [] });
      groups.get(key).members.push(item);
    }
    this.snapshot = new Map(list.map((item) => [item.pid, item]));
    const result = [];
    for (const group of groups.values()) {
      const protectedReason = this.protection(group, chain);
      const system = group.members.some((item) => item.uid !== this.uid) || systemRoots.some((root) => insidePath(group.path, root));
      if (system && !includeSystem) continue;
      const service = group.members.map((item) => servicePids.get(item.pid)).find(Boolean) || null;
      const interpreter = group.kind === 'process' && /^(?:python[\d.]*|node|ruby|perl|java|bash|sh|zsh|deno|bun|php)$/i.test(group.name);
      const detail = interpreter ? group.members.map((item) => item.args).sort((a, b) => b.length - a.length)[0]?.slice(0, 200) || null : null;
      result.push({
        key: group.key, name: group.name, path: group.path, kind: group.kind, system, detail,
        count: group.members.length,
        memory: group.members.reduce((sum, item) => sum + (item.memory || 0), 0),
        cpu: Math.round(group.members.reduce((sum, item) => sum + item.cpu, 0) * 10) / 10,
        started: group.members.map((item) => item.started).sort()[0],
        pids: group.members.map((item) => ({ pid: item.pid, started: item.started })),
        service, protectedReason,
        canQuit: !protectedReason && group.kind === 'app',
        canTerminate: !protectedReason,
      });
    }
    result.sort((a, b) => b.memory - a.memory);
    return { memory, processes: result, measuredAt: Date.now() };
  }

  async memory() {
    const [total, swap, pressure] = await Promise.all([
      this.command('/usr/sbin/sysctl', ['-n', 'hw.memsize']).then(Number).catch(() => null),
      this.command('/usr/sbin/sysctl', ['-n', 'vm.swapusage']).catch(() => ''),
      this.command('/usr/bin/memory_pressure', ['-Q']).catch(() => ''),
    ]);
    const megabytes = (name) => { const match = new RegExp(`${name} = ([\\d.]+)M`).exec(swap); return match ? Math.round(Number(match[1]) * 1024 ** 2) : null; };
    const free = /free percentage: (\d+)%/.exec(pressure);
    return { total, swapUsed: megabytes('used'), swapTotal: megabytes('total'), freePercent: free ? Number(free[1]) : null };
  }

  // Kiểm tra lại từng PID: vẫn cùng thời điểm khởi động và file chạy như lúc hiển thị (tránh PID bị tái sử dụng).
  async verify(key, pids) {
    if (typeof key !== 'string' || !Array.isArray(pids) || pids.length === 0 || pids.length > 500 || pids.some((entry) => !Number.isSafeInteger(entry?.pid) || entry.pid <= 1 || typeof entry.started !== 'string')) throw new UserError('Danh sách tiến trình không hợp lệ. Hãy làm mới.');
    const list = await this.processes();
    const current = new Map(list.map((item) => [item.pid, item]));
    const chain = this.ancestry(list);
    const members = [];
    for (const { pid, started } of pids) {
      const item = current.get(pid);
      const shown = this.snapshot.get(pid);
      if (!item || !shown || item.started !== started || shown.started !== started || item.executable !== shown.executable) continue;
      if ((appBundleOf(item.executable) || item.executable) !== key) continue;
      members.push(item);
    }
    if (!members.length) throw new UserError('Tiến trình đã thoát hoặc thay đổi. Hãy làm mới danh sách.', 409);
    const reason = this.protection({ path: key, members }, chain);
    if (reason) throw new UserError(reason, 403);
    return members;
  }

  async quitApp(key, pids) {
    await this.verify(key, pids);
    if (!key.endsWith('.app')) throw new UserError('Chỉ thoát được ứng dụng .app. Hãy dùng “Dừng tiến trình”.');
    let bundleId;
    try { bundleId = (await this.command('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', path.join(key, 'Contents/Info.plist')])).trim(); }
    catch { throw new UserError('Không đọc được thông tin ứng dụng. Hãy dùng “Dừng tiến trình”.'); }
    try {
      await this.command('/usr/bin/osascript', ['-e', 'on run argv\n tell application id (item 1 of argv) to quit\nend run', bundleId], { timeout: 30000 });
    } catch {
      throw new UserError('Ứng dụng chưa thoát. Có thể nó đang hỏi lưu tài liệu, hoặc macOS chưa cho phép điều khiển (System Settings → Privacy & Security → Automation). Có thể dùng “Dừng tiến trình”.');
    }
    return { ok: true, message: 'Đã yêu cầu ứng dụng thoát.' };
  }

  async terminate(key, pids) {
    const members = await this.verify(key, pids);
    let stopped = 0;
    for (const item of members) {
      try { this.kill(item.pid, 'SIGTERM'); stopped += 1; } catch (error) { if (error.code !== 'ESRCH') throw new UserError('Không dừng được tiến trình. Có thể thiếu quyền.'); }
    }
    return { ok: true, message: `Đã gửi yêu cầu dừng ${stopped} tiến trình.` };
  }

  async readPlist(file) {
    const json = await this.command('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file]);
    return JSON.parse(json);
  }

  async logSize(file) {
    if (typeof file !== 'string') return null;
    try { return (await this.io.stat(file)).size; } catch { return null; }
  }

  async launchServices() {
    const [list, disabled] = await Promise.all([
      this.command('/bin/launchctl', ['list']).then(parseLaunchctlList).catch(() => new Map()),
      this.command('/bin/launchctl', ['print-disabled', `gui/${this.uid}`]).then(parseDisabled).catch(() => new Map()),
    ]);
    this.loaded = list;
    this.disabled = disabled;
    return list;
  }

  async listServices() {
    await this.launchServices();
    const folders = [
      [path.join(this.home, 'Library/LaunchAgents'), 'user'],
      ['/Library/LaunchAgents', 'all-users'],
      ['/Library/LaunchDaemons', 'system'],
    ];
    const services = [];
    this.services = new Map();
    for (const [folder, scope] of folders) {
      let names = [];
      try { names = (await this.io.readdir(folder)).filter((name) => name.endsWith('.plist')); } catch { continue; }
      for (const name of names) {
        const file = path.join(folder, name);
        let plist;
        try { plist = await this.readPlist(file); } catch { continue; }
        const label = typeof plist.Label === 'string' ? plist.Label : path.basename(name, '.plist');
        const program = plist.Program || (Array.isArray(plist.ProgramArguments) ? plist.ProgramArguments.join(' ') : '');
        const executable = plist.Program || plist.ProgramArguments?.[0] || '';
        const app = appBundleOf(`${executable}/`) || appBundleOf(program);
        const loaded = this.loaded.get(label);
        const disabled = this.disabled.get(label) ?? plist.Disabled === true;
        const [outLog, errorLog] = await Promise.all([this.logSize(plist.StandardOutPath), this.logSize(plist.StandardErrorPath)]);
        const manageable = scope === 'user';
        const service = {
          id: `${scope}:${label}`, label, file, scope, program: program.slice(0, 400),
          owner: app ? path.basename(app, '.app') : null,
          schedule: describeSchedule(plist),
          state: disabled ? 'disabled' : loaded?.pid ? 'running' : loaded ? 'loaded' : scope === 'user' ? 'stopped' : 'unknown',
          pid: loaded?.pid ?? null, lastExit: loaded?.status ?? null,
          logs: [[plist.StandardOutPath, outLog], [plist.StandardErrorPath, errorLog]].filter(([file, size]) => file && size !== null).map(([file, size]) => ({ path: file, size })),
          protectedReason: manageable ? null : scope === 'system'
            ? 'Dịch vụ hệ thống chạy bằng quyền quản trị. Gỡ bằng ứng dụng sở hữu nó.'
            : 'Dịch vụ cho mọi tài khoản, cần quyền quản trị. Gỡ bằng ứng dụng sở hữu nó.',
        };
        this.services.set(service.id, service);
        services.push(service);
      }
    }
    const order = { running: 0, loaded: 1, stopped: 2, disabled: 3, unknown: 4 };
    services.sort((a, b) => Number(a.scope !== 'user') - Number(b.scope !== 'user') || order[a.state] - order[b.state] || a.label.localeCompare(b.label));
    return { services, measuredAt: Date.now() };
  }

  service(id) {
    const service = this.services.get(id);
    if (!service) throw new UserError('Không tìm thấy dịch vụ. Hãy làm mới danh sách.', 404);
    if (service.protectedReason) throw new UserError(service.protectedReason, 403);
    return service;
  }

  // Tắt ngay và không cho tự chạy lại khi đăng nhập. File cấu hình được giữ nguyên để bật lại.
  async disableService(id) {
    const { label } = this.service(id);
    const target = `gui/${this.uid}/${label}`;
    try { await this.command('/bin/launchctl', ['bootout', target]); } catch { /* ponytail: chưa nạp thì bootout báo lỗi; vẫn tiếp tục disable. */ }
    await this.command('/bin/launchctl', ['disable', target]);
    return { ok: true, message: 'Đã tắt dịch vụ và chặn tự chạy lại. File cấu hình vẫn được giữ.' };
  }

  async enableService(id) {
    const { label, file } = this.service(id);
    await this.command('/bin/launchctl', ['enable', `gui/${this.uid}/${label}`]);
    try { await this.command('/bin/launchctl', ['bootstrap', `gui/${this.uid}`, file]); } catch { /* ponytail: đã nạp sẵn thì bootstrap báo lỗi; trạng thái được đọc lại khi làm mới. */ }
    return { ok: true, message: 'Đã bật lại dịch vụ.' };
  }
}
