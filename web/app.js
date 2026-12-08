const $ = (id) => document.getElementById(id);
const titles = {
  overview: ['Một góc nhìn rõ ràng hơn.', 'Biết dung lượng nằm ở đâu. Hiểu tác động trước khi dọn.'],
  suggestions: ['Dọn có hiểu biết.', 'Các vị trí đã nhận diện. Gợi ý không có nghĩa là không có rủi ro.'],
  folders: ['Dung lượng nằm ở đâu?', 'Duyệt từng nhánh. Quét riêng thư mục cần đo, không phải đợi cả ổ đĩa.'],
  files: ['Những file chiếm chỗ.', 'Các file từ khoảng 100 MB trở lên. Xem công dụng trước khi quyết định.'],
  processes: ['Máy đang chạy những gì?', 'Ứng dụng và dịch vụ nền đang dùng RAM, CPU. Thoát cái không cần để máy nhẹ hơn và swap bớt chiếm ổ.'],
};
const browsing = () => ['suggestions', 'folders', 'files'].includes(view);
const riskLabels = { low: 'An toàn', medium: 'Nên xem lại', high: 'Quan trọng', unknown: 'Chưa rõ' };
const riskReasons = { high: 'Có thể chứa dữ liệu quan trọng hoặc khó lấy lại.', unknown: 'Công cụ chưa nhận ra mục này; hãy chắc bạn biết nó là gì.' };
const confidenceLabels = { high: 'Cao · dựa trên vị trí đã nhận diện', medium: 'Vừa · cần kiểm tra thêm', low: 'Thấp · chưa đủ bằng chứng' };
const phaseLabels = { unmeasured: 'Chưa tính', queued: 'Chờ tính', measuring: 'Đang tính', partial: 'Chưa đầy đủ', stale: 'Cần đo lại', skipped: 'Bỏ qua' };
let state;
let view = 'overview';
let rootId;
let directoryId;
let results;
let page = 1;
let detailId;
let detailRequest = 0;
let queryRequest = 0;
let busy = false;
let connected = true;
let selected = new Map();
let preview;
let resultTimer;
let lastResultFetch = 0;
let toastTimer;
let treeRoot;
let treeScanId;
let treeScanStatus;
let fetchingResults = false;
let resultsPending = false;
let resultsDeferred = false;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(text, callback, className = 'text-button') {
  const node = element('button', text, className);
  node.type = 'button';
  node.addEventListener('click', callback);
  return node;
}

function bytes(value, decimal = true) {
  if (value === null || value === undefined) return 'Chưa tính';
  if (value === 0) return '0 B';
  const base = decimal ? 1000 : 1024;
  const units = decimal ? ['B', 'KB', 'MB', 'GB', 'TB'] : ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const index = Math.min(Math.floor(Math.log(value) / Math.log(base)), units.length - 1);
  return `${new Intl.NumberFormat('vi', { maximumFractionDigits: index > 1 ? decimal ? 2 : 1 : 0 }).format(value / base ** index)} ${units[index]}`;
}

function sizeText(item, field = 'allocatedBytes') {
  if (item[field] === null || item[field] === undefined) return item.accessError ? 'Không đọc đủ' : phaseLabels[item.sizeState] || 'Chưa tính';
  return `${bytes(item[field])}${item.sizeState !== 'complete' ? ` · ${phaseLabels[item.sizeState] || 'Chưa đo đủ'}` : ''}`;
}

function timestamp(value) {
  return value ? new Date(value).toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' }) : 'Chưa đo';
}

function notify(message) {
  $('toast').textContent = message;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 7000);
}

async function api(route, body) {
  const response = await fetch(route, body === undefined ? { cache: 'no-store' } : {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Disk-Cleaner': '1' }, body: JSON.stringify(body),
  });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || 'Yêu cầu không hoàn tất.');
  return value;
}

async function action(operation) {
  if (busy) return;
  busy = true;
  renderControls();
  try { return await operation(); }
  catch (error) { notify(error.message || 'Không kết nối được với backend.'); }
  finally { busy = false; renderControls(); }
}

function renderControls() {
  const running = state?.scan?.status === 'running';
  const unavailable = !connected || busy || state?.cleanupBusy;
  $('quick-scan').disabled = unavailable || running;
  $('refresh-scan').disabled = unavailable || running;
  $('deep-scan').disabled = unavailable || running;
  $('scan-directory').disabled = unavailable || running;
  $('pick-folder').disabled = unavailable;
  $('stop-scan').disabled = unavailable;
  $('stop-scan').hidden = !running;
  $('preview-trash').disabled = unavailable || running || selected.size === 0;
  $('confirm-trash').disabled = unavailable || running || !preview?.items?.length;
  $('selection-scanning').hidden = !running;
  $('cancel-trash').disabled = busy;
  $('trash-dialog').querySelector('.dialog-close').disabled = busy;
  document.querySelectorAll('[data-scan-item]').forEach((node) => { node.disabled = unavailable || running; });
}

function renderSelection() {
  $('selection-bar').hidden = selected.size === 0;
  $('selection-count').textContent = `${selected.size} mục đã chọn`;
  const entries = [...selected.values()].filter((item) => ![...selected.values()].some((parent) => parent.id !== item.id && item.path.startsWith(`${parent.path}/`)));
  const allocations = new Set();
  const known = entries.reduce((sum, item) => {
    if (item.allocationId && allocations.has(item.allocationId)) return sum;
    if (item.allocationId) allocations.add(item.allocationId);
    return sum + (item.allocatedBytes || 0);
  }, 0);
  $('selection-size').textContent = `${bytes(known)} ước tính${entries.some((item) => item.allocatedBytes === null || item.sizeState !== 'complete') ? ' · có mục chưa đo đủ' : ''}`;
  const selectable = (results?.items || []).filter((item) => !item.protectedReason);
  $('select-page').checked = selectable.length > 0 && selectable.every((item) => selected.has(item.id));
  $('select-page').indeterminate = selectable.some((item) => selected.has(item.id)) && !$('select-page').checked;
  $('select-page').disabled = selectable.length === 0;
  renderControls();
}

function renderStorage(root) {
  const disk = root?.disk;
  $('disk-categories').replaceChildren();
  $('disk-meter').replaceChildren();
  $('disk-name').textContent = disk?.name || 'Không gian trên ổ đĩa';
  if (!disk || disk.error) {
    $('disk-used').textContent = '—';
    $('disk-total').textContent = disk?.error || 'Chưa đọc được dung lượng';
    $('disk-free').textContent = '—';
    $('disk-meter').setAttribute('aria-label', 'Chưa đọc được dung lượng ổ đĩa');
    $('disk-mount').textContent = root?.path || '';
    $('disk-note').textContent = state.startupError || 'Kiểm tra quyền truy cập rồi quét lại.';
    return;
  }
  $('disk-used').textContent = bytes(disk.used, true);
  $('disk-total').textContent = `/ ${bytes(disk.total, true)} đã dùng`;
  $('disk-free').textContent = bytes(disk.available, true);
  const totals = { documents: 0, applications: 0, developer: 0, trash: 0, system: 0 };
  for (const device of disk.devices || []) {
    if (device === disk.systemDevice && disk.systemBytes !== null) continue;
    const usage = state.scan?.usage?.[device];
    if (usage) for (const key of Object.keys(totals)) totals[key] += usage[key] || 0;
  }
  const macos = Math.min(disk.used, disk.systemBytes || 0);
  const measured = Object.values(totals).reduce((sum, value) => sum + value, 0);
  const scale = measured ? Math.min(1, Math.max(0, disk.used - macos) / measured) : 1;
  const unclassified = Math.max(0, disk.used - macos - measured);
  const categories = [
    ['documents', 'Tài liệu', totals.documents], ['applications', 'Ứng dụng', totals.applications],
    ['developer', 'Phát triển', totals.developer], ['trash', 'Thùng rác', totals.trash],
    ['system', 'Dữ liệu hệ thống đã đo', totals.system], ['macos', 'macOS', macos],
    ['unclassified', 'Chưa phân loại', unclassified], ['free', 'Trống', disk.available],
  ];
  const descriptions = [];
  for (const [key, label, value] of categories) {
    const text = value > 0 || ['unclassified', 'free'].includes(key) ? bytes(value, true) : key === 'macos' ? 'Chưa đọc được' : 'Chưa ghi nhận';
    descriptions.push(`${label}: ${text}`);
    const segment = element('span', null, 'storage-segment');
    segment.dataset.storage = key;
    segment.style.flexGrow = String(key in totals ? value * scale : value);
    segment.title = `${label}: ${text}`;
    if (value) $('disk-meter').append(segment);
    const entry = element('tr');
    const swatch = element('i');
    swatch.dataset.storage = key;
    swatch.setAttribute('aria-hidden', 'true');
    const name = element('th');
    name.scope = 'row';
    name.append(swatch, element('span', label));
    entry.append(name, element('td', text));
    $('disk-categories').append(entry);
  }
  $('disk-meter').setAttribute('aria-label', `${bytes(disk.used, true)} trên ${bytes(disk.total, true)} đã dùng. ${descriptions.join('. ')}`);
  $('disk-mount').textContent = `${disk.source === 'apfs-container' ? 'Toàn container APFS' : 'Filesystem'} · Phạm vi: ${root.path} · Đọc lúc ${timestamp(disk.measuredAt)}`;
  $('disk-note').textContent = [
    state.startupError,
    disk.source === 'filesystem' ? 'Chưa đọc được tổng container APFS; đang hiển thị riêng filesystem.' : 'Tổng ổ dùng GB như macOS. macOS có thể tính thêm dung lượng có thể thu hồi.',
    state.scan ? `Các nhóm ước tính từ phạm vi ${state.scan.paths.join(', ')}; phần chưa quét, thiếu quyền, snapshot và volume phụ còn ở “Chưa phân loại”.` : 'Quét để phân nhóm dung lượng; macOS lấy trực tiếp từ volume hệ thống.',
    state.scan?.usageStale ? 'Phân nhóm cần quét lại sau khi chuyển Thùng rác.' : '',
    scale < 1 ? 'File APFS có thể dùng chung block; thanh được chuẩn hoá về tổng dung lượng ổ.' : '',
  ].filter(Boolean).join(' ');
}

function renderScanProgress(scan) {
  const progress = scan?.progress;
  const running = scan?.status === 'running';
  $('scan-progress').hidden = !progress;
  document.querySelector('.scan-card').classList.toggle('scanning', running);
  if (!progress) return;
  const { percent, estimated, done, total } = progress;
  const finished = ['complete', 'partial'].includes(scan.status);
  $('scan-percent').textContent = percent === null ? running ? '…' : '—' : `${percent}%`;
  $('scan-progress-label').textContent = finished ? 'Lượt quét đã kết thúc' : scan.status === 'cancelled' ? 'Đã dừng quét' : scan.status === 'error' ? 'Quét bị gián đoạn' : percent === null ? 'Đang xác định tiến độ' : estimated ? 'Tiến độ quét sâu · ước tính' : 'Tiến độ đo dung lượng';
  $('scan-progress-detail').textContent = finished
    ? scan.status === 'partial' ? '100% lượt quét; kết quả có thể chưa đầy đủ hoặc có mục bị bỏ qua.' : 'Đã xử lý xong phạm vi được chọn.'
    : percent === null ? 'Chưa biết tổng số mục; kết quả vẫn cập nhật khi nhận diện vị trí và tìm file lớn.'
    : `${done.toLocaleString('vi')}/${total.toLocaleString('vi')} ${scan.mode === 'quick' ? 'vị trí đã xử lý trong giai đoạn đo' : 'nhánh đã xử lý; các nhánh khác nhau về kích thước, ước tính có thể điều chỉnh'}.`;
  if (percent === null && running) $('scan-progress-bar').removeAttribute('value');
  else $('scan-progress-bar').value = percent ?? 0;
  $('scan-progress-bar').setAttribute('aria-valuetext', percent === null ? 'Chưa xác định tổng số mục' : `${percent}%${estimated ? ', ước tính theo nhánh thư mục' : ''}`);
}

function renderState(next) {
  if (state && next.revision < state.revision) return;
  state = next;
  if (!rootId) { rootId = state.defaultRootId || state.homeId; directoryId = rootId; }
  const picker = $('root-picker');
  const previousOptions = [...picker.options].map((option) => option.value).join(',');
  if (previousOptions !== state.roots.map((root) => root.id).join(',')) {
    picker.replaceChildren(...state.roots.map((root) => {
      const option = element('option', root.id === state.startupRootId ? `${root.disk?.name || 'Ổ khởi động'} · Toàn ổ` : root.id === state.homeId ? `Home · ${root.name}` : root.name);
      option.value = root.id;
      option.title = root.path;
      return option;
    }));
  }
  picker.value = rootId;
  const root = state.roots.find((item) => item.id === rootId);
  renderStorage(root);
  $('permission-app').textContent = state.backend?.terminalApp || 'Ứng dụng đang chạy backend: Terminal, iTerm, VS Code hoặc ứng dụng tương ứng';
  $('permission-process').textContent = state.backend?.executable ? `Node đang chạy: ${state.backend.executable}` : '';
  $('deep-scan').textContent = rootId === state.startupRootId ? 'Quét sâu toàn ổ' : 'Quét sâu phạm vi';
  const scan = state.scan;
  renderScanProgress(scan);
  if (scan) {
    if ((treeScanId !== scan.id || (treeScanStatus === 'running' && scan.status !== 'running')) && view === 'folders') renderTree(true);
    treeScanId = scan.id;
    treeScanStatus = scan.status;
    const labels = { running: 'Đang quét', complete: 'Đã quét xong', partial: scan.mode === 'quick' ? 'Đã có kết quả nhanh · chưa đầy đủ' : 'Đã quét · có phần bị bỏ qua', cancelled: 'Đã dừng · giữ kết quả hiện có', error: 'Quét chưa hoàn tất' };
    const stages = { discover: 'Đang nhận diện gợi ý', spotlight: 'Đang tìm file lớn bằng Spotlight', measure: 'Đang tính dung lượng' };
    $('scan-title').textContent = scan.status === 'running' && scan.mode === 'quick' ? stages[scan.stage] || labels.running : labels[scan.status];
    $('scan-dot').classList.toggle('running', scan.status === 'running');
    $('scan-time').textContent = `${scan.mode === 'quick' ? 'Quét nhanh' : 'Quét sâu'} · ${timestamp(scan.startedAt)}`;
    $('scan-summary').textContent = scan.mode === 'quick'
      ? `${scan.checked.toLocaleString('vi')} mục đã kiểm tra · ${scan.large.toLocaleString('vi')} file lớn${scan.totalSuggestions ? ` · đã xử lý ${scan.measuredSuggestions}/${scan.totalSuggestions} vị trí` : ''}. Gợi ý${scan.wholeStartup ? ', Ứng dụng và Thùng rác' : ''} được tự đo; dùng quét sâu để phân nhóm đầy đủ hơn. Spotlight có thể bỏ sót file.`
      : `${scan.checked.toLocaleString('vi')} mục · ${scan.folders.toLocaleString('vi')} thư mục · ${scan.files.toLocaleString('vi')} file · ${scan.large.toLocaleString('vi')} file lớn. ${scan.wholeStartup ? 'Gồm volume macOS và Data; bỏ đường dẫn volume trùng và ổ ngoài.' : 'Không tự vượt sang filesystem khác.'} Không đi theo symlink.`;
    $('scan-current').hidden = !scan.currentPath;
    $('scan-current').textContent = `Phạm vi: ${scan.paths.join(' · ')}${scan.status === 'running' ? ` · Đang đọc: ${scan.currentPath}` : ''}`;
    $('scan-current').title = `${scan.paths.join('\n')}\n${scan.currentPath}`;
    $('scan-issues').hidden = scan.errors + scan.skipped === 0;
    const permissionErrors = scan.permissionErrors || 0;
    const intentional = (scan.linksSkipped || 0) + (scan.specialSkipped || 0);
    $('issues-summary').textContent = `${permissionErrors} thiếu quyền · ${scan.errors - permissionErrors} lỗi khác · ${scan.skipped} mục bỏ qua${scan.errors + scan.skipped - intentional > scan.issues.length ? ' · tối đa 20 mục, ưu tiên lỗi truy cập' : ''}`;
    $('scan-skipped-note').hidden = intentional === 0;
    $('scan-skipped-note').textContent = `${(scan.linksSkipped || 0).toLocaleString('vi')} liên kết và ${(scan.specialSkipped || 0).toLocaleString('vi')} mục đặc biệt được bỏ qua chủ động để tránh đi vòng, đọc thiết bị hoặc cộng trùng. Đây không phải lỗi thiếu quyền; Full Disk Access không thay đổi cách xử lý này.`;
    $('scan-permissions').hidden = permissionErrors === 0;
    const kinds = { permission: 'Thiếu quyền', error: 'Lỗi', skipped: 'Bỏ qua' };
    $('issues-list').replaceChildren(...scan.issues.map((issue) => element('li', `${kinds[issue.kind] || 'Lưu ý'}${issue.code ? ` (${issue.code})` : ''} · ${issue.path}: ${issue.message}`)));
  } else {
    $('scan-title').textContent = 'Sẵn sàng phân tích';
  }
  for (const item of state.roots) if (selected.has(item.id)) selected.delete(item.id);
  renderSelection();
  scheduleResults();
}

function setView(nextView) {
  view = nextView;
  page = 1;
  $('page-title').textContent = titles[view][0];
  $('page-description').textContent = titles[view][1];
  $('overview-panel').hidden = view !== 'overview';
  $('browser-panel').hidden = !browsing();
  $('processes-panel').hidden = view !== 'processes';
  document.querySelector('.scan-card').hidden = view === 'processes';
  document.querySelectorAll('.nav-button').forEach((node) => {
    const active = node.dataset.view === view;
    node.classList.toggle('active', active);
    if (active) node.setAttribute('aria-current', 'page');
    else node.removeAttribute('aria-current');
  });
  $('scan-directory').hidden = view !== 'folders';
  $('folder-tree').hidden = view !== 'folders';
  queryRequest += 1;
  if (browsing()) { refreshResults(); if (view === 'folders') renderTree(); }
  if (view === 'processes') refreshProcesses();
}

function scheduleResults() {
  if (!browsing() || !rootId || resultTimer) return;
  resultTimer = setTimeout(() => {
    resultTimer = null;
    if ($('results-body').contains(document.activeElement)) { resultsDeferred = true; return; }
    refreshResults();
    if (detailId && !$('detail-panel').querySelector('button:focus, input:focus')) showDetail(detailId, false);
  }, Math.max(0, 1000 - (Date.now() - lastResultFetch)));
}

async function refreshResults() {
  if (!browsing() || !rootId) return;
  const request = queryRequest;
  if (fetchingResults) { resultsPending = true; return; }
  fetchingResults = true;
  lastResultFetch = Date.now();
  const parameters = new URLSearchParams({ view, rootId, directoryId, q: $('search').value, sort: $('sort').value, page, risk: $('risk-filter').value });
  $('results-panel').setAttribute('aria-busy', 'true');
  try {
    const value = await api(`/api/items?${parameters}`);
    if (request !== queryRequest) return;
    results = value;
    page = value.page;
    renderResults();
  } catch (error) {
    if (request !== queryRequest) return;
    $('directory-error').textContent = error.message;
    $('directory-error').hidden = false;
    $('results-body').replaceChildren();
    results = null;
    renderSelection();
  } finally {
    fetchingResults = false;
    $('results-panel').removeAttribute('aria-busy');
    if (resultsPending) { resultsPending = false; scheduleResults(); }
  }
}

function navigateDirectory(id) {
  directoryId = id;
  page = 1;
  $('search').value = '';
  setView('folders');
}

function renderResults() {
  $('result-count').textContent = `${results.total.toLocaleString('vi')} mục${$('risk-filter').value ? ` mức “${riskLabels[$('risk-filter').value]}”` : ''}${view === 'files' ? ' · dung lượng trên đĩa' : ''}`;
  $('select-all-results').hidden = results.total === 0;
  $('directory-error').textContent = results.accessError || '';
  $('directory-error').hidden = !results.accessError;
  $('breadcrumbs').hidden = view !== 'folders';
  $('breadcrumbs').replaceChildren();
  for (const [index, crumb] of results.breadcrumbs.entries()) {
    if (index) $('breadcrumbs').append(element('span', '/'));
    const node = button(crumb.name, () => navigateDirectory(crumb.id));
    node.title = crumb.path;
    $('breadcrumbs').append(node);
  }
  $('results-body').replaceChildren(...results.items.map((item) => {
    if (selected.has(item.id)) {
      if (item.protectedReason || selected.get(item.id).version !== item.version) {
        selected.delete(item.id);
        notify('Một mục đã thay đổi hoặc được bảo vệ; đã bỏ chọn. Hãy xem lại trước khi dọn.');
      }
      else selected.set(item.id, item);
    }
    const row = element('tr');
    row.classList.toggle('selected', selected.has(item.id));
    const checkCell = element('td', null, 'check-cell');
    const check = element('input');
    check.type = 'checkbox';
    check.checked = selected.has(item.id);
    check.disabled = Boolean(item.protectedReason);
    check.setAttribute('aria-label', `Chọn ${item.name}`);
    check.title = item.protectedReason ? `Không xoá được ở đây: ${item.protectedReason}` : 'Chọn để xem trước khi dọn';
    check.addEventListener('change', () => {
      if (check.checked) selected.set(item.id, item);
      else selected.delete(item.id);
      row.classList.toggle('selected', check.checked);
      renderSelection();
    });
    checkCell.append(check);
    const nameCell = element('td', null, 'file-cell');
    nameCell.append(element('span', item.kind === 'directory' ? 'DIR' : item.kind === 'symlink' ? 'LINK' : 'FILE', 'file-kind'));
    nameCell.append(button(item.name, () => showDetail(item.id), 'file-name'));
    const filepath = element('p', item.path, 'file-path');
    filepath.title = item.path;
    nameCell.append(filepath);
    if (item.kind === 'directory') nameCell.append(button('Mở thư mục ↗', () => navigateDirectory(item.id), 'text-button file-open'));
    const sizeCell = element('td', sizeText(item), 'size-cell');
    if (item.sizeState === 'complete' && item.logicalBytes !== item.allocatedBytes) sizeCell.append(element('small', `${bytes(item.logicalBytes)} logic`));
    if (item.accessError) sizeCell.append(element('small', 'Không đọc đủ · xem chi tiết'));
    if (item.shared) sizeCell.append(element('small', 'Hard link · dùng chung'));
    const riskCell = element('td');
    riskCell.append(element('span', riskLabels[item.explanation.risk], `badge ${item.explanation.risk}`));
    if (item.protectedReason) riskCell.append(element('small', `Không xoá được ở đây: ${item.protectedReason}`, 'risk-note locked'));
    else if (item.explanation.risk === 'unknown') riskCell.append(element('small', 'Xoá được, cần tick xác nhận', 'risk-note'));
    row.append(checkCell, nameCell, sizeCell, riskCell);
    return row;
  }));
  $('empty-state').hidden = results.items.length > 0;
  $('empty-title').textContent = results.accessError ? 'Có phần chưa đọc được' : $('search').value ? 'Không có mục khớp bộ lọc' : 'Chưa có kết quả trong phạm vi này';
  $('empty-description').textContent = results.accessError ? 'Kiểm tra quyền truy cập rồi quét lại; đây không phải kết luận thư mục rỗng.' : view === 'files' ? 'Spotlight có thể chưa lập chỉ mục. Dùng quét sâu để tìm trực tiếp các file từ 100 MiB.' : view === 'suggestions' ? 'Quét sâu để nhận diện thêm dependency và dữ liệu phát triển. Không có gợi ý không có nghĩa là ổ đĩa đã sạch.' : 'Thư mục có thể rỗng, vừa thay đổi hoặc không có mục khớp tìm kiếm.';
  $('page-label').textContent = `Trang ${results.page} / ${results.pages} · tối đa 100 mục/trang`;
  $('previous-page').disabled = results.page <= 1;
  $('next-page').disabled = results.page >= results.pages;
  renderSelection();
}

async function showDetail(id, focus = true) {
  const request = ++detailRequest;
  detailId = id;
  try {
    const item = await api(`/api/items/${encodeURIComponent(id)}`);
    if (request !== detailRequest) return;
    const panel = $('detail-panel');
    const explanation = item.explanation;
    panel.replaceChildren(element('span', 'CHI TIẾT MỤC', 'eyebrow'), element('h2', item.name), element('p', item.path, 'detail-path'), element('span', `Mức độ: ${riskLabels[explanation.risk]}`, `badge ${explanation.risk}`));
    if (item.protectedReason) panel.append(element('p', `Không xoá được ở đây. ${item.protectedReason}`, 'detail-locked'));
    const info = element('dl');
    const fields = [
      ['Ứng dụng liên quan', explanation.app || 'Không rõ'], ['Công dụng', explanation.purpose],
      ['Dung lượng trên đĩa', sizeText(item)],
      ['Dung lượng logic', sizeText(item, 'logicalBytes')], ['Bằng chứng', explanation.evidence], ['Độ chắc chắn', confidenceLabels[explanation.confidence]],
      ['Nếu xoá thì sao?', explanation.impact], ['Khả năng tạo lại', explanation.recovery], ['Thời điểm đo', timestamp(item.measuredAt)],
    ];
    for (const [label, value] of fields) info.append(element('dt', label), element('dd', value));
    panel.append(info);
    if (item.accessError) panel.append(element('p', item.accessError, 'detail-warning'));
    if (item.shared) panel.append(element('p', 'File có hard link. Dung lượng dùng chung chỉ được cộng một lần khi quét; xoá một đường dẫn có thể không thu hồi dung lượng.', 'detail-warning'));
    panel.append(element('p', 'Dung lượng là ước tính; số thực tế giải phóng có thể khác một chút.', 'detail-warning'));
    const actions = element('div', null, 'detail-actions');
    actions.append(button('Mở vị trí trong Finder', () => action(() => api('/api/reveal', { id: item.id })), 'button'));
    if (item.kind === 'directory') {
      actions.append(button('Duyệt bên trong', () => navigateDirectory(item.id), 'button'));
      const scan = button('Quét sâu riêng mục này', () => startScan('deep', item.id), 'button');
      scan.dataset.scanItem = item.id;
      scan.disabled = busy || !connected || state?.scan?.status === 'running';
      actions.append(scan);
    }
    if (!item.protectedReason) actions.append(button(selected.has(item.id) ? 'Bỏ chọn mục này' : 'Chọn để xem trước khi dọn', () => {
      if (selected.has(item.id)) selected.delete(item.id);
      else selected.set(item.id, item);
      renderSelection();
      if (results) renderResults();
      showDetail(item.id, false);
    }, 'button'));
    panel.append(actions);
    if (focus) { panel.tabIndex = -1; panel.focus({ preventScroll: true }); }
  } catch (error) { if (focus && request === detailRequest) notify(error.message); }
}

function treeNode(item, open = false) {
  const li = element('li');
  const details = element('details');
  const summary = element('summary');
  const label = button(item.name, (event) => { event.preventDefault(); navigateDirectory(item.id); });
  label.title = item.path;
  summary.append(label);
  const children = element('ul');
  let loaded = false;
  const load = async (nextPage = 1) => {
    try {
      const response = await api(`/api/items?${new URLSearchParams({ view: 'tree', rootId, directoryId: item.id, sort: 'name', page: nextPage })}`);
      if (!li.isConnected) return;
      if (nextPage === 1) children.replaceChildren();
      for (const child of response.items) children.append(treeNode(child));
      if (response.accessError) children.append(element('li', response.accessError));
      if (response.page < response.pages) {
        const more = element('li');
        more.append(button('Thêm thư mục…', () => { more.remove(); load(nextPage + 1); }));
        children.append(more);
      }
      loaded = true;
    } catch { children.replaceChildren(element('li', 'Chưa đọc được')); }
  };
  details.addEventListener('toggle', () => { if (details.open && !loaded) load(); });
  details.append(summary, children);
  li.append(details);
  details.open = open;
  return li;
}

function renderTree(force = false) {
  if (treeRoot === rootId && !force) return;
  treeRoot = rootId;
  const root = state.roots.find((item) => item.id === rootId);
  if (!root) return;
  const list = element('ul');
  list.append(treeNode(root, true));
  $('folder-tree').replaceChildren(list);
}

function changeRoot(id) {
  rootId = id;
  directoryId = id;
  selected.clear();
  detailId = null;
  detailRequest += 1;
  results = null;
  $('results-body').replaceChildren();
  $('detail-panel').replaceChildren(element('p', 'Chọn một mục để xem công dụng và tác động khi xoá.'));
  $('search').value = '';
  renderState(state);
  setView(view);
  if (view === 'folders') renderTree(true);
}

function startScan(mode, scope = rootId) {
  return action(async () => {
    queryRequest += 1;
    selected.clear();
    renderSelection();
    await api('/api/scans', { rootIds: [scope], mode, force: true });
    renderState(await api('/api/state'));
    await refreshResults();
  });
}

async function previewTrash() {
  await action(async () => {
    preview = await api('/api/trash/preview', { ids: [...selected.keys()], versions: Object.fromEntries([...selected].map(([id, item]) => [id, item.version])) });
    $('acknowledge-risk').checked = false;
    $('risk-acknowledgement').classList.remove('attention');
    $('acknowledge-hint').hidden = true;
    $('risk-acknowledgement').hidden = !preview.requiresAcknowledgement;
    $('trash-dialog-error').hidden = true;
    $('trash-preview-list').replaceChildren(...preview.items.map((item) => {
      const row = element('article', null, 'preview-item');
      row.append(element('strong', item.name), element('span', riskLabels[item.explanation.risk], `badge ${item.explanation.risk}`), element('p', item.path, 'preview-path'));
      if (riskReasons[item.explanation.risk]) row.append(element('p', `Cần xác nhận: ${riskReasons[item.explanation.risk]}`, 'preview-reason'));
      row.append(element('p', item.explanation.impact), element('p', `Dung lượng: ${sizeText(item)} · ước tính`));
      return row;
    }));
    const messages = preview.errors.map((error) => `${selected.get(error.id)?.name || error.id}: ${error.message}`);
    if (preview.collapsed) messages.push(`${preview.collapsed} mục con đã gộp vào thư mục cha để tránh thao tác và cộng trùng.`);
    $('trash-preview-errors').textContent = messages.join('\n');
    $('trash-preview-errors').hidden = messages.length === 0;
    $('trash-dialog').showModal();
  });
}

document.querySelectorAll('[data-view]').forEach((node) => node.addEventListener('click', () => setView(node.dataset.view)));
$('root-picker').addEventListener('change', (event) => changeRoot(event.target.value));
$('quick-scan').addEventListener('click', () => startScan('quick'));
$('deep-scan').addEventListener('click', () => startScan('deep'));
$('refresh-scan').addEventListener('click', () => startScan(state?.scan?.mode || 'quick'));
$('scan-directory').addEventListener('click', () => startScan('deep', directoryId));
const stopScan = () => action(async () => { await api('/api/scans/cancel', {}); renderState(await api('/api/state')); await refreshResults(); });
$('stop-scan').addEventListener('click', stopScan);
$('stop-to-clean').addEventListener('click', stopScan);
$('pick-folder').addEventListener('click', () => action(async () => {
  const { root } = await api('/api/pick-folder', {});
  if (!root) return;
  renderState(await api('/api/state'));
  changeRoot(root.id);
  if (state.scan?.status !== 'running') {
    await api('/api/scans', { rootIds: [root.id], mode: 'quick', force: true });
    renderState(await api('/api/state'));
  }
}));
let searchTimer;
$('search').addEventListener('input', () => { queryRequest += 1; clearTimeout(searchTimer); searchTimer = setTimeout(() => { page = 1; refreshResults(); }, 180); });
$('sort').addEventListener('change', () => { queryRequest += 1; page = 1; refreshResults(); });
$('risk-filter').addEventListener('change', () => { queryRequest += 1; page = 1; refreshResults(); });
// Chọn mọi mục được phép dọn trong kết quả đang lọc (nhiều trang), tối đa 200 mục cho một lần dọn.
$('select-all-results').addEventListener('click', () => action(async () => {
  const limit = 200;
  for (let next = 1; selected.size < limit; next += 1) {
    const value = await api(`/api/items?${new URLSearchParams({ view, rootId, directoryId, q: $('search').value, sort: $('sort').value, page: next, risk: $('risk-filter').value })}`);
    for (const item of value.items) if (!item.protectedReason && selected.size < limit) selected.set(item.id, item);
    if (next >= value.pages) break;
  }
  if (results) renderResults();
  notify(`Đã chọn ${selected.size} mục${selected.size >= limit ? ' (tối đa 200 mục mỗi lần dọn; dọn xong rồi chọn tiếp)' : ''}. Bấm “Xem trước khi dọn” để kiểm tra.`);
}));
$('previous-page').addEventListener('click', () => { queryRequest += 1; page -= 1; refreshResults(); });
$('next-page').addEventListener('click', () => { queryRequest += 1; page += 1; refreshResults(); });
$('select-page').addEventListener('change', (event) => {
  for (const item of results?.items || []) if (!item.protectedReason) {
    if (event.target.checked) selected.set(item.id, item);
    else selected.delete(item.id);
  }
  renderResults();
});
$('clear-selection').addEventListener('click', () => { selected.clear(); renderSelection(); if (results) renderResults(); });
$('preview-trash').addEventListener('click', previewTrash);
$('acknowledge-risk').addEventListener('change', () => {
  if ($('acknowledge-risk').checked) { $('acknowledge-hint').hidden = true; $('risk-acknowledgement').classList.remove('attention'); }
  renderControls();
});
$('cancel-trash').addEventListener('click', () => $('trash-dialog').close());
$('trash-dialog').addEventListener('cancel', (event) => { if (busy) event.preventDefault(); });
$('confirm-trash').addEventListener('click', () => {
  if (preview?.requiresAcknowledgement && !$('acknowledge-risk').checked) {
    const box = $('risk-acknowledgement');
    box.classList.remove('attention');
    void box.offsetWidth;
    box.classList.add('attention');
    $('acknowledge-hint').hidden = false;
    box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    $('acknowledge-risk').focus();
    return;
  }
  return confirmTrash();
});
const confirmTrash = () => action(async () => {
  try {
    const { results: outcomes } = await api('/api/trash', { confirmationId: preview.confirmationId, acknowledgeRisk: $('acknowledge-risk').checked });
    const successful = outcomes.filter((item) => item.ok);
    selected.clear();
    preview = null;
    detailId = null;
    detailRequest += 1;
    $('detail-panel').replaceChildren(element('p', 'Đã cập nhật kết quả. Dung lượng thư mục liên quan cần quét lại.'));
    notify(`${successful.length}/${outcomes.length} mục đã vào Thùng rác. Dung lượng chưa được giải phóng.${outcomes.some((item) => !item.ok) ? '\nMột số mục chưa chuyển được; xem kết quả từng mục.' : ''}`);
    $('trash-preview-list').replaceChildren(...outcomes.map((outcome) => {
      const row = element('article', null, 'preview-item');
      row.append(element('strong', outcome.ok ? 'Đã chuyển' : 'Chưa chuyển'), element('p', outcome.path || outcome.id, 'preview-path'), element('p', outcome.message));
      return row;
    }));
    $('trash-dialog-title').textContent = 'Kết quả chuyển vào Thùng rác';
    $('trash-dialog-title').tabIndex = -1;
    $('trash-dialog-title').focus();
    $('risk-acknowledgement').hidden = true;
    $('trash-preview-errors').hidden = true;
    $('confirm-trash').hidden = true;
    $('cancel-trash').textContent = 'Đóng';
    queryRequest += 1;
    directoryId = rootId;
    renderState(await api('/api/state'));
    await refreshResults();
    renderTree(true);
  } catch (error) { $('trash-dialog-error').textContent = error.message; $('trash-dialog-error').hidden = false; }
});
$('trash-dialog').addEventListener('close', () => { $('trash-dialog-title').textContent = 'Chuyển vào Thùng rác?'; $('confirm-trash').hidden = false; $('cancel-trash').textContent = 'Giữ lại'; });
for (const id of ['open-permissions', 'scan-permissions']) $(id).addEventListener('click', () => $('permissions-dialog').showModal());
$('settings-button').addEventListener('click', () => action(() => api('/api/permissions', {})));
$('results-body').addEventListener('focusout', () => {
  setTimeout(() => {
    if (resultsDeferred && !$('results-body').contains(document.activeElement)) {
      resultsDeferred = false;
      scheduleResults();
    }
  }, 0);
});

let processData;
let serviceData;
let processTimer;
let processAction;

function processButton(text, callback, className = 'button compact') {
  return button(text, callback, className);
}

function renderMemory(memory) {
  const gb = (value) => bytes(value, true);
  const swapRatio = memory.swapTotal ? memory.swapUsed / memory.swapTotal : 0;
  $('memory-title').textContent = memory.total ? `RAM ${gb(memory.total)} · ${memory.freePercent ?? '—'}% còn trống` : 'Chưa đọc được bộ nhớ';
  $('swap-meter').replaceChildren();
  const used = element('span', null, 'storage-segment');
  used.dataset.storage = swapRatio > 0.6 ? 'trash' : 'applications';
  used.style.flexGrow = String(memory.swapUsed || 0);
  const free = element('span', null, 'storage-segment');
  free.dataset.storage = 'free';
  free.style.flexGrow = String(Math.max(0, (memory.swapTotal || 0) - (memory.swapUsed || 0)));
  $('swap-meter').append(used, free);
  $('swap-meter').setAttribute('aria-label', `Swap đang dùng ${gb(memory.swapUsed)} trên ${gb(memory.swapTotal)}`);
  $('memory-note').textContent = `Swap đang dùng ${gb(memory.swapUsed || 0)}. Khi RAM không đủ, macOS ghi tạm dữ liệu xuống ổ (swap), làm máy chậm và chiếm dung lượng ổ. Thoát bớt ứng dụng dùng nhiều bộ nhớ; phần swap đã dùng thường chỉ trả lại hết sau khi khởi động lại máy.${swapRatio > 0.6 ? ' Hiện swap đang cao.' : ''}`;
}

function confirmProcess(title, message, label, run) {
  processAction = run;
  $('process-dialog-title').textContent = title;
  $('process-dialog-message').textContent = message;
  $('process-confirm').textContent = label;
  $('process-dialog-error').hidden = true;
  $('process-dialog').showModal();
}

function serviceFor(label) {
  return serviceData?.services.find((service) => service.label === label && !service.protectedReason) || null;
}

function renderProcesses() {
  if (!processData) return;
  renderMemory(processData.memory);
  $('process-count').textContent = `${processData.processes.length} nhóm · cập nhật ${timestamp(processData.measuredAt)}`;
  $('process-body').replaceChildren(...processData.processes.slice(0, 150).map((group) => {
    const row = element('tr');
    const name = element('td', null, 'file-cell');
    name.append(element('span', group.kind === 'app' ? 'APP' : 'PROC', 'file-kind'), element('strong', group.name, 'process-name'));
    const info = element('p', group.detail || group.path, 'file-path');
    info.title = group.detail || group.path;
    name.append(info);
    if (group.count > 1) name.append(element('small', `${group.count} tiến trình`, 'risk-note'));
    if (group.service) name.append(element('small', `Dịch vụ nền ${group.service}: dừng thì tự bật lại, hãy tắt dịch vụ.`, 'risk-note locked'));
    const memory = element('td', bytes(group.memory, true), 'size-cell');
    if (group.memory >= 2e9) { memory.classList.add('heavy'); memory.append(element('small', 'Dùng nhiều')); }
    const cpu = element('td', `${group.cpu.toLocaleString('vi')}%`, 'size-cell');
    const actions = element('td');
    const box = element('div', null, 'process-actions');
    if (group.protectedReason) actions.append(element('small', group.protectedReason, 'risk-note'));
    else {
      const pids = group.pids;
      if (group.canQuit) box.append(processButton('Thoát', () => confirmProcess(`Thoát ${group.name}?`, 'Ứng dụng được yêu cầu đóng như khi bấm Cmd+Q. Nếu có tài liệu chưa lưu, nó sẽ hỏi bạn trước.', 'Thoát ứng dụng', () => api('/api/processes/quit', { key: group.key, pids }))));
      const service = group.service && serviceFor(group.service);
      if (service && service.state !== 'disabled') box.append(processButton('Tắt dịch vụ nền', () => confirmService(service, 'disable'), 'button compact danger'));
      else box.append(processButton('Dừng', () => confirmProcess(`Dừng ${group.name}?`, `Gửi yêu cầu dừng tới ${group.count} tiến trình. Dữ liệu chưa lưu trong ${group.kind === 'app' ? 'ứng dụng' : 'tiến trình'} này có thể mất.${group.service ? ' Đây là dịch vụ nền nên có thể tự bật lại.' : ''}`, 'Dừng tiến trình', () => api('/api/processes/terminate', { key: group.key, pids })), 'button compact danger'));
      actions.append(box);
    }
    row.append(name, memory, cpu, actions);
    return row;
  }));
}

const stateLabels = { running: ['Đang chạy', 'medium'], loaded: ['Sẵn sàng', 'low'], stopped: ['Không chạy', 'unknown'], disabled: ['Đã tắt', 'unknown'], unknown: ['Hệ thống quản lý', 'unknown'] };

function confirmService(service, mode) {
  const disable = mode === 'disable';
  confirmProcess(disable ? `Tắt ${service.label}?` : `Bật lại ${service.label}?`,
    disable ? 'Dịch vụ dừng ngay và không tự chạy khi đăng nhập nữa. File cấu hình được giữ, có thể bật lại ở đây.' : 'Dịch vụ được phép tự chạy lại và khởi động ngay nếu cấu hình yêu cầu.',
    disable ? 'Tắt dịch vụ' : 'Bật lại', () => api(`/api/services/${mode}`, { id: service.id }));
}

function renderServices() {
  if (!serviceData) return;
  $('service-body').replaceChildren(...serviceData.services.map((service) => {
    const row = element('tr');
    const name = element('td', null, 'file-cell');
    name.append(element('strong', service.owner ? `${service.owner} · ${service.label}` : service.label, 'process-name'));
    const program = element('p', service.program, 'file-path');
    program.title = `${service.program}\n${service.file}`;
    name.append(program, element('small', service.schedule, 'risk-note'));
    const [label, tone] = stateLabels[service.state];
    const state = element('td');
    state.append(element('span', label, `badge ${tone}`));
    if (service.pid) state.append(element('small', `PID ${service.pid}`, 'risk-note'));
    else if (service.lastExit && service.state !== 'disabled') state.append(element('small', `Lần chạy trước lỗi (mã ${service.lastExit})`, 'risk-note locked'));
    const logs = element('td', service.logs.length ? bytes(service.logs.reduce((sum, log) => sum + log.size, 0), true) : '—', 'size-cell');
    if (service.logs.length) logs.title = service.logs.map((log) => `${log.path}: ${bytes(log.size, true)}`).join('\n');
    const actions = element('td');
    if (service.protectedReason) actions.append(element('small', service.protectedReason, 'risk-note'));
    else actions.append(service.state === 'disabled'
      ? processButton('Bật lại', () => confirmService(service, 'enable'))
      : processButton('Tắt', () => confirmService(service, 'disable'), 'button compact danger'));
    row.append(name, state, logs, actions);
    return row;
  }));
}

let processRequest = 0;
async function refreshProcesses() {
  clearTimeout(processTimer);
  if (view !== 'processes') return;
  const request = ++processRequest;
  try {
    const [processes, services] = await Promise.all([api(`/api/processes?system=${$('show-system').checked ? 1 : 0}`), api('/api/services')]);
    if (request !== processRequest) return;
    processData = processes;
    serviceData = services;
    renderProcesses();
    renderServices();
  } catch (error) { notify(error.message); }
  finally {
    // Tự làm mới khi đang xem tab, trừ lúc hộp thoại xác nhận đang mở.
    if (view === 'processes' && request === processRequest) processTimer = setTimeout(() => { if (!$('process-dialog').open && document.visibilityState === 'visible') refreshProcesses(); else processTimer = setTimeout(refreshProcesses, 10000); }, 10000);
  }
}

$('refresh-processes').addEventListener('click', refreshProcesses);
$('show-system').addEventListener('change', refreshProcesses);
$('process-cancel').addEventListener('click', () => $('process-dialog').close());
$('process-confirm').addEventListener('click', () => action(async () => {
  try {
    const { message } = await processAction();
    $('process-dialog').close();
    notify(message);
    setTimeout(refreshProcesses, 1500);
  } catch (error) { $('process-dialog-error').textContent = error.message; $('process-dialog-error').hidden = false; }
}));

try {
  renderState(await api('/api/state'));
  const events = new EventSource('/api/events');
  events.addEventListener('state', (event) => {
    connected = true;
    $('connection-warning').hidden = true;
    renderState(JSON.parse(event.data));
  });
  events.onopen = () => { connected = true; $('connection-warning').hidden = true; renderControls(); };
  events.onerror = () => { connected = false; $('connection-warning').hidden = false; renderControls(); };
} catch (error) {
  connected = false;
  $('connection-warning').hidden = false;
  $('connection-warning').textContent = `${error.message} Giữ terminal đang chạy rồi tải lại trang.`;
  renderControls();
}
