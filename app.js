/**
 * CẤU HÌNH HỆ THỐNG (CHỈ ADMIN CÀI ĐẶT 1 LẦN)
 * Lưu ý bảo mật: Không lưu ADMIN_EMAIL tại file công khai này.
 * Quyền Admin được xác thực hoàn toàn phía máy chủ Google Apps Script (Code.gs).
 */
const APP_CONFIG = {
  // 1. Google OAuth 2.0 Client ID (tạo tại Google Cloud Console, thêm domain GitHub Pages vào Authorized JavaScript origins)
  GOOGLE_CLIENT_ID: "473970938030-01bgjmdirir7n1nvqcv7c0jnds8c24p3.apps.googleusercontent.com",

  // 2. URL Web App sau khi deploy file Code.gs trên Google Apps Script của Admin
  GAS_WEBAPP_URL: "https://script.google.com/macros/s/YOUR_DEPLOYED_SCRIPT_ID/exec"
};

const SESSION_USER_KEY = 'fin_google_user_session_v1';
const AI_KEY_STORAGE = 'fin_gemini_api_key_v1';

let currentUser = null; // { email, name, picture, sub, idToken, isAdmin }
let isCurrentUserAdmin = false;
let appData = null;
let autoSyncTimer = null;

// Trạng thái bộ lọc xuất Excel
let excelFilterMode = 'month';
let selectedExcelMonth = null;
let selectedExcelYear = null;

// =========================================================================
// 1. XÁC THỰC ĐĂNG NHẬP GOOGLE & PHÂN QUYỀN ADMIN / USER
// =========================================================================
function decodeJwtPayload(token) {
  const base64Url = token.split('.')[1];
  const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
  const jsonPayload = decodeURIComponent(
    atob(base64)
      .split('')
      .map(c => '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2))
      .join('')
  );
  return JSON.parse(jsonPayload);
}

function initGoogleSignIn() {
  if (typeof google === 'undefined' || !google.accounts?.id) {
    setTimeout(initGoogleSignIn, 300);
    return;
  }

  google.accounts.id.initialize({
    client_id: APP_CONFIG.GOOGLE_CLIENT_ID,
    callback: handleGoogleCredentialResponse,
    auto_select: false
  });

  const btnContainer = document.getElementById('googleSignInBtnContainer');
  if (btnContainer) {
    google.accounts.id.renderButton(btnContainer, {
      theme: 'filled_blue',
      size: 'large',
      shape: 'pill',
      text: 'signin_with',
      logo_alignment: 'left',
      width: 280
    });
  }
}

async function handleGoogleCredentialResponse(response) {
  const errEl = document.getElementById('loginErrorMsg');
  if (errEl) errEl.style.display = 'none';

  try {
    const idToken = response.credential;
    const payload = decodeJwtPayload(idToken);

    currentUser = {
      email: payload.email,
      name: payload.name || payload.email.split('@')[0],
      picture: payload.picture || '',
      sub: payload.sub,
      idToken: idToken,
      isAdmin: false
    };
    isCurrentUserAdmin = false;

    sessionStorage.setItem(SESSION_USER_KEY, JSON.stringify(currentUser));
    await enterAuthenticatedApp();
  } catch (err) {
    if (errEl) {
      errEl.textContent = 'Đăng nhập Google thất bại: ' + err.message;
      errEl.style.display = 'block';
    }
  }
}

function isAdminUser() {
  return isCurrentUserAdmin === true;
}

function updateAdminUIState() {
  const adminBtn = document.getElementById('adminPanelBtn');
  const roleBadge = document.getElementById('userRoleBadge');
  if (!adminBtn || !roleBadge) return;

  if (isAdminUser()) {
    adminBtn.style.display = 'inline-flex';
    roleBadge.style.display = 'inline-block';
  } else {
    adminBtn.style.display = 'none';
    roleBadge.style.display = 'none';
  }
}

async function enterAuthenticatedApp() {
  // Ẩn màn hình login, hiển thị giao diện chính
  document.getElementById('loginScreen').style.display = 'none';
  document.getElementById('appShell').style.display = 'block';

  // Cập nhật thông tin người dùng trên thanh Topbar
  document.getElementById('userDisplayName').textContent = currentUser.name;
  document.getElementById('userAvatar').src =
    currentUser.picture || `https://ui-avatars.com/api/?name=${encodeURIComponent(currentUser.name)}&background=254EDB&color=fff`;

  // Cập nhật trạng thái nút Admin (sẽ được xác nhận lại từ server sau khi sync)
  isCurrentUserAdmin = Boolean(currentUser.isAdmin);
  updateAdminUIState();

  // Nạp dữ liệu cục bộ tạm thời của riêng user này trong lúc chờ đồng bộ từ Drive Admin
  appData = loadLocalUserCache(currentUser.email);
  renderAll();

  // Gửi thông tin user & tải dữ liệu từ Google Drive của Admin
  await syncWithAdminDrive('login_and_load');
}

function logoutUser() {
  sessionStorage.removeItem(SESSION_USER_KEY);
  currentUser = null;
  isCurrentUserAdmin = false;
  appData = null;

  if (typeof google !== 'undefined' && google.accounts?.id) {
    google.accounts.id.disableAutoSelect();
  }

  document.getElementById('appShell').style.display = 'none';
  document.getElementById('loginScreen').style.display = 'flex';
  showToast('Đã đăng xuất tài khoản.');
}

// =========================================================================
// 2. ĐỒNG BỘ THÔNG TIN USER & DỮ LIỆU VÀO GOOGLE DRIVE CỦA ADMIN
// =========================================================================
function setSyncStatus(state, text) {
  const dot = document.getElementById('syncDot');
  const label = document.getElementById('syncStatusText');
  if (!dot || !label) return;
  dot.className = 'status-dot' + (state ? ' ' + state : '');
  label.textContent = text;
}

function isGasConfigured() {
  return APP_CONFIG.GAS_WEBAPP_URL && !APP_CONFIG.GAS_WEBAPP_URL.includes('YOUR_DEPLOYED_SCRIPT_ID');
}

async function syncWithAdminDrive(actionType) {
  if (!currentUser) return;

  if (!isGasConfigured()) {
    setSyncStatus('connected', 'Đã đăng nhập • Lưu cục bộ (Chưa gắn URL Apps Script Admin)');
    return;
  }

  setSyncStatus('syncing', actionType === 'login_and_load' ? 'Đang tải dữ liệu tài khoản...' : 'Đang lưu dữ liệu...');

  try {
    const bodyPayload = {
      action: actionType,
      idToken: currentUser.idToken,
      userProfile: {
        email: currentUser.email,
        name: currentUser.name,
        picture: currentUser.picture,
        sub: currentUser.sub
      },
      financialData: actionType === 'save_data' ? appData : null
    };

    const res = await fetch(APP_CONFIG.GAS_WEBAPP_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(bodyPayload)
    });

    const result = await res.json();
    if (!result.success) {
      throw new Error(result.error || 'Lỗi đồng bộ dữ liệu hệ thống');
    }

    if (actionType === 'login_and_load') {
      // Nhận quyền Admin trực tiếp từ máy chủ Google Apps Script
      isCurrentUserAdmin = Boolean(result.isAdmin);
      currentUser.isAdmin = isCurrentUserAdmin;
      sessionStorage.setItem(SESSION_USER_KEY, JSON.stringify(currentUser));
      updateAdminUIState();

      if (result.financialData && result.financialData.months) {
        appData = result.financialData;
        saveLocalUserCache(currentUser.email, appData);
        renderAll();
      } else {
        // User đăng nhập lần đầu -> đẩy dữ liệu khởi tạo lên Drive Admin
        await syncWithAdminDrive('save_data');
        return;
      }
    }

    const timeStr = new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
    setSyncStatus('connected', `Đã lưu tự động lúc ${timeStr}`);
  } catch (err) {
    setSyncStatus('', 'Lưu ngoại tuyến (Đang chờ kết nối máy chủ)');
    console.warn('Sync warning:', err.message);
  }
}

// =========================================================================
// 3. QUẢN LÝ DỮ LIỆU MẶC ĐỊNH & LƯU TRỮ THEO TỪNG EMAIL
// =========================================================================
function getDefaultData() {
  return {
    currentMonth: "2026-12",
    emergencyFundCurrent: 5000000,
    goldPricePerChi: 8500000,
    months: {
      "2026-12": {
        label: "Tháng 12/2026",
        incomes: [
          { id: "inc_1", name: "Lương cứng", amount: 8300000, type: "fixed" },
          { id: "inc_2", name: "Phụ cấp", amount: 2700000, type: "fixed" },
          { id: "inc_3", name: "Hoa hồng", amount: 1000000, type: "variable" }
        ],
        expenseCategories: [
          {
            id: "cat_1",
            name: "Nhà ở & Hóa đơn cố định",
            color: "#254EDB",
            open: true,
            items: [
              { id: "exp_1", name: "Tiền thuê nhà / phòng trọ", amount: 3500000, max: 6000000 },
              { id: "exp_2", name: "Điện, nước, internet, gửi xe", amount: 0, max: 2000000 }
            ]
          },
          {
            id: "cat_2",
            name: "Ăn uống & Nhu yếu phẩm",
            color: "#059669",
            open: true,
            items: [
              { id: "exp_3", name: "Đi chợ / nấu ăn hàng ngày", amount: 3000000, max: 5000000 },
              { id: "exp_4", name: "Ăn ngoài, cà phê, giao lưu", amount: 1000000, max: 3000000 }
            ]
          },
          {
            id: "cat_3",
            name: "Di chuyển & Cá nhân",
            color: "#D97706",
            open: true,
            items: [
              { id: "exp_5", name: "Xăng xe / đi lại", amount: 500000, max: 2000000 },
              { id: "exp_6", name: "Đồ dùng cá nhân & hiếu hỉ", amount: 500000, max: 3000000 }
            ]
          }
        ],
        allocation: {
          longTerm: 45,
          shortTerm: 33,
          emergency: 22
        }
      }
    }
  };
}

function getUserStorageKey(email) {
  return `fin_liquidity_user_${email.toLowerCase()}`;
}

function loadLocalUserCache(email) {
  try {
    const raw = localStorage.getItem(getUserStorageKey(email));
    if (!raw) return getDefaultData();
    const parsed = JSON.parse(raw);
    if (!parsed.months || Object.keys(parsed.months).length === 0) return getDefaultData();
    return parsed;
  } catch (e) {
    return getDefaultData();
  }
}

function saveLocalUserCache(email, data) {
  localStorage.setItem(getUserStorageKey(email), JSON.stringify(data));
}

function saveData() {
  if (!currentUser || !appData) return;
  saveLocalUserCache(currentUser.email, appData);

  // Tự động đẩy dữ liệu lên Google Drive của Admin sau 1.5 giây ngừng thao tác
  clearTimeout(autoSyncTimer);
  autoSyncTimer = setTimeout(() => {
    syncWithAdminDrive('save_data');
  }, 1500);
}

// =========================================================================
// 4. TÍNH TOÁN CHỈ SỐ & RENDER GIAO DIỆN
// =========================================================================
function formatVND(num) {
  return Math.round(Number(num) || 0).toLocaleString('vi-VN') + ' ₫';
}

function showToast(msg) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 3200);
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getActiveMonthObj() {
  if (!appData.months[appData.currentMonth]) {
    appData.currentMonth = Object.keys(appData.months).sort().pop();
  }
  return appData.months[appData.currentMonth];
}

function computeMonthMetrics(monthKey) {
  const m = appData.months[monthKey];
  const fixedIncome = m.incomes
    .filter(i => i.type === 'fixed')
    .reduce((s, i) => s + (Number(i.amount) || 0), 0);
  const variableIncome = m.incomes
    .filter(i => i.type !== 'fixed')
    .reduce((s, i) => s + (Number(i.amount) || 0), 0);
  const totalIncome = fixedIncome + variableIncome;

  let totalExpense = 0;
  m.expenseCategories.forEach(cat => {
    cat.items.forEach(item => {
      totalExpense += (Number(item.amount) || 0);
    });
  });

  const surplus = Math.max(0, totalIncome - totalExpense);
  const netBalance = totalIncome - totalExpense;
  const savingsRate = totalIncome > 0 ? (netBalance / totalIncome) * 100 : 0;
  const fixedRatio = totalIncome > 0 ? (fixedIncome / totalIncome) * 100 : 0;
  const expenseRatio = totalIncome > 0 ? (totalExpense / totalIncome) * 100 : 0;
  const fixedCoverage = fixedIncome > 0 ? (totalExpense / fixedIncome) * 100 : 0;

  const alloc = m.allocation || { longTerm: 45, shortTerm: 33, emergency: 22 };
  const longTermAmt = Math.round(surplus * (alloc.longTerm / 100));
  const shortTermAmt = Math.round(surplus * (alloc.shortTerm / 100));
  const emergencyAmt = Math.max(0, surplus - longTermAmt - shortTermAmt);

  const goldPrice = Number(appData.goldPricePerChi) || 8500000;
  const goldChiMonthly = goldPrice > 0 ? longTermAmt / goldPrice : 0;

  const emergencyCurrent = Number(appData.emergencyFundCurrent) || 0;
  const emergencyMonths = totalExpense > 0 ? emergencyCurrent / totalExpense : 0;

  return {
    monthKey,
    label: m.label || monthKey,
    fixedIncome,
    variableIncome,
    totalIncome,
    totalExpense,
    surplus,
    netBalance,
    savingsRate,
    fixedRatio,
    expenseRatio,
    fixedCoverage,
    alloc,
    longTermAmt,
    shortTermAmt,
    emergencyAmt,
    goldChiMonthly,
    emergencyMonths
  };
}

function renderAll() {
  if (!appData) return;
  renderMonthSelect();
  const m = getActiveMonthObj();
  const metrics = computeMonthMetrics(appData.currentMonth);

  // KPI Cards
  document.getElementById('kpiTotalIncome').textContent = formatVND(metrics.totalIncome);
  document.getElementById('kpiFixedRatio').textContent = `Cố định: ${metrics.fixedRatio.toFixed(0)}%`;
  document.getElementById('kpiIncomeBreakdown').textContent =
    `Cố định: ${formatVND(metrics.fixedIncome)} • Biến động: ${formatVND(metrics.variableIncome)}`;

  document.getElementById('kpiTotalExpense').textContent = formatVND(metrics.totalExpense);
  document.getElementById('kpiExpenseRatio').textContent = `${metrics.expenseRatio.toFixed(1)}% thu nhập`;
  document.getElementById('kpiFixedCoverage').textContent =
    `Chiếm ${metrics.fixedCoverage.toFixed(1)}% thu nhập cố định`;

  document.getElementById('kpiNetSurplus').textContent = formatVND(metrics.netBalance);
  document.getElementById('kpiSavingsRate').textContent = `${metrics.savingsRate.toFixed(1)}%`;

  document.getElementById('kpiGoldMonthly').textContent = `${metrics.goldChiMonthly.toFixed(2)} chỉ/tháng`;
  document.getElementById('kpiGoldYearly').textContent = `~${(metrics.goldChiMonthly * 12).toFixed(2)} chỉ vàng 9999 / năm`;
  document.getElementById('kpiEmergencyMonths').textContent = `${metrics.emergencyMonths.toFixed(1)} tháng đệm`;

  const fixedSurplus = metrics.fixedIncome - metrics.totalExpense;
  const badgeEl = document.getElementById('fixedSurplusBadge');
  badgeEl.textContent = `Dư từ lương cứng: ${fixedSurplus >= 0 ? '+' : ''}${formatVND(fixedSurplus)}`;
  badgeEl.className = fixedSurplus >= 0 ? 'badge badge-green' : 'badge badge-red';

  // Danh sách Thu nhập
  const incList = document.getElementById('incomeList');
  incList.innerHTML = '';
  m.incomes.forEach((inc, idx) => {
    const row = document.createElement('div');
    row.className = 'income-row';
    row.innerHTML = `
      <input type="text" value="${escapeHtml(inc.name)}" onchange="updateIncome(${idx}, 'name', this.value)" />
      <select class="input-clean" onchange="updateIncome(${idx}, 'type', this.value)">
        <option value="fixed" ${inc.type === 'fixed' ? 'selected' : ''}>Cố định</option>
        <option value="variable" ${inc.type !== 'fixed' ? 'selected' : ''}>Biến động</option>
      </select>
      <input type="number" step="100000" class="money-input" value="${inc.amount}" onchange="updateIncome(${idx}, 'amount', this.value)" />
      <button class="btn btn-danger-soft btn-sm" onclick="deleteIncome(${idx})" title="Xóa">✕</button>
    `;
    incList.appendChild(row);
  });

  // Danh mục Chi tiêu
  const catContainer = document.getElementById('expenseCategoriesContainer');
  catContainer.innerHTML = '';
  m.expenseCategories.forEach((cat, cIdx) => {
    const catTotal = cat.items.reduce((s, it) => s + (Number(it.amount) || 0), 0);
    const box = document.createElement('div');
    box.className = 'category-box';

    let itemsHtml = '';
    if (cat.open !== false) {
      itemsHtml = `<div class="category-body">` + cat.items.map((item, iIdx) => {
        const pct = item.max > 0 ? Math.min(100, (item.amount / item.max) * 100) : 0;
        const fillColor = pct >= 95 ? '#DC2626' : (pct >= 75 ? '#D97706' : '#254EDB');
        return `
          <div class="expense-item">
            <div class="expense-top">
              <input type="text" value="${escapeHtml(item.name)}" onchange="updateExpenseItem(${cIdx}, ${iIdx}, 'name', this.value)" />
              <input type="number" step="50000" class="money-input" value="${item.amount}" onchange="updateExpenseItem(${cIdx}, ${iIdx}, 'amount', this.value)" />
              <button class="btn btn-danger-soft btn-sm" onclick="deleteExpenseItem(${cIdx}, ${iIdx})">✕</button>
            </div>
            <div class="expense-slider-row">
              <input type="range" min="0" max="${item.max || 5000000}" step="50000" value="${item.amount}"
                oninput="updateExpenseItem(${cIdx}, ${iIdx}, 'amount', this.value, true)"
                onchange="updateExpenseItem(${cIdx}, ${iIdx}, 'amount', this.value, false)" />
              <span class="cap-label">Trần: ${formatVND(item.max || 5000000)}</span>
            </div>
            <div class="progress-track">
              <div class="progress-fill" style="width:${pct}%; background:${fillColor};"></div>
            </div>
          </div>
        `;
      }).join('') + `
        <div style="display:flex; justify-content:space-between; margin-top:4px;">
          <button class="btn btn-outline btn-sm" onclick="addExpenseItem(${cIdx})">+ Thêm khoản chi</button>
          <button class="btn btn-danger-soft btn-sm" onclick="deleteExpenseCategory(${cIdx})">Xóa nhóm</button>
        </div>
      </div>`;
    }

    box.innerHTML = `
      <div class="category-head" onclick="toggleCategory(${cIdx})">
        <div class="category-head-left">
          <span class="cat-dot" style="background:${cat.color || '#254EDB'}"></span>
          <span>${escapeHtml(cat.name)}</span>
        </div>
        <div style="display:flex; align-items:center; gap:10px;">
          <strong style="font-size:14px;">${formatVND(catTotal)}</strong>
          <span style="color:var(--text-muted); font-size:12px;">${cat.open !== false ? '▲' : '▼'}</span>
        </div>
      </div>
      ${itemsHtml}
    `;
    catContainer.appendChild(box);
  });

  // Tháp thanh khoản 3 tầng
  document.getElementById('pyramidPoolBadge').textContent = `Nguồn phân bổ: ${formatVND(metrics.surplus)}`;
  document.getElementById('t1PctLabel').textContent = `${metrics.alloc.longTerm}%`;
  document.getElementById('t2PctLabel').textContent = `${metrics.alloc.shortTerm}%`;
  document.getElementById('t3PctLabel').textContent = `${metrics.alloc.emergency}%`;

  document.getElementById('t1AmountLabel').textContent = formatVND(metrics.longTermAmt);
  document.getElementById('t1GoldSub').textContent =
    `≈ ${metrics.goldChiMonthly.toFixed(2)} chỉ vàng/tháng • Thanh khoản thấp, tích sản dài hạn`;

  document.getElementById('t2AmountLabel').textContent = formatVND(metrics.shortTermAmt);
  document.getElementById('t2Sub').textContent =
    `Sổ kỳ hạn 1–6 tháng • Tích lũy ${formatVND(metrics.shortTermAmt * 12)}/năm`;

  document.getElementById('t3AmountLabel').textContent = formatVND(metrics.emergencyAmt);
  document.getElementById('t3Sub').textContent =
    `Quỹ hiện có: ${formatVND(appData.emergencyFundCurrent)} (${metrics.emergencyMonths.toFixed(1)} tháng chi tiêu)`;

  document.getElementById('sliderT1').value = metrics.alloc.longTerm;
  document.getElementById('sliderT2').value = metrics.alloc.shortTerm;
  document.getElementById('sliderT3').value = metrics.alloc.emergency;
  document.getElementById('sliderT1Val').textContent = `${metrics.alloc.longTerm}%`;
  document.getElementById('sliderT2Val').textContent = `${metrics.alloc.shortTerm}%`;
  document.getElementById('sliderT3Val').textContent = `${metrics.alloc.emergency}%`;

  document.getElementById('goldPriceInput').value = appData.goldPricePerChi || 8500000;
  document.getElementById('emergencyFundInput').value = appData.emergencyFundCurrent || 0;

  refreshDiagnosticsAndPrompt();
}

function renderMonthSelect() {
  const sel = document.getElementById('monthSelect');
  const keys = Object.keys(appData.months).sort().reverse();
  sel.innerHTML = keys.map(k =>
    `<option value="${k}" ${k === appData.currentMonth ? 'selected' : ''}>${appData.months[k].label || k}</option>`
  ).join('');
}

function switchMonth(monthKey) {
  appData.currentMonth = monthKey;
  saveData();
  renderAll();
}

// =========================================================================
// 5. THAO TÁC CRUD THU NHẬP, CHI TIÊU, THÁNG MỚI
// =========================================================================
function updateIncome(idx, field, value) {
  const m = getActiveMonthObj();
  m.incomes[idx][field] = field === 'amount' ? (Number(value) || 0) : value;
  saveData();
  renderAll();
}

function addIncomeItem() {
  const m = getActiveMonthObj();
  m.incomes.push({
    id: 'inc_' + Date.now(),
    name: 'Khoản thu mới',
    amount: 500000,
    type: 'variable'
  });
  saveData();
  renderAll();
}

function deleteIncome(idx) {
  const m = getActiveMonthObj();
  if (m.incomes.length <= 1) {
    showToast('Cần giữ lại ít nhất 1 nguồn thu nhập.');
    return;
  }
  m.incomes.splice(idx, 1);
  saveData();
  renderAll();
}

function toggleCategory(cIdx) {
  const m = getActiveMonthObj();
  m.expenseCategories[cIdx].open = m.expenseCategories[cIdx].open === false ? true : false;
  saveData();
  renderAll();
}

function updateExpenseItem(cIdx, iIdx, field, value, liveOnly = false) {
  const m = getActiveMonthObj();
  const val = field === 'amount' ? (Number(value) || 0) : value;
  m.expenseCategories[cIdx].items[iIdx][field] = val;
  if (field === 'amount' && val > (m.expenseCategories[cIdx].items[iIdx].max || 5000000)) {
    m.expenseCategories[cIdx].items[iIdx].max = Math.ceil(val / 1000000) * 1000000;
  }
  if (!liveOnly) saveData();
  renderAll();
}

function addExpenseItem(cIdx) {
  const m = getActiveMonthObj();
  m.expenseCategories[cIdx].items.push({
    id: 'exp_' + Date.now(),
    name: 'Khoản chi mới',
    amount: 200000,
    max: 2000000
  });
  saveData();
  renderAll();
}

function deleteExpenseItem(cIdx, iIdx) {
  const m = getActiveMonthObj();
  m.expenseCategories[cIdx].items.splice(iIdx, 1);
  saveData();
  renderAll();
}

function addExpenseCategory() {
  const m = getActiveMonthObj();
  m.expenseCategories.push({
    id: 'cat_' + Date.now(),
    name: 'Danh mục chi mới',
    color: '#254EDB',
    open: true,
    items: [
      { id: 'exp_' + (Date.now() + 1), name: 'Khoản chi mẫu', amount: 0, max: 2000000 }
    ]
  });
  saveData();
  renderAll();
}

function deleteExpenseCategory(cIdx) {
  const m = getActiveMonthObj();
  m.expenseCategories.splice(cIdx, 1);
  saveData();
  renderAll();
}

function updateAllocation(changedKey, rawVal) {
  const m = getActiveMonthObj();
  const val = Math.max(0, Math.min(100, Number(rawVal) || 0));
  const keys = ['longTerm', 'shortTerm', 'emergency'];
  const others = keys.filter(k => k !== changedKey);
  const rem = 100 - val;
  const otherSum = (m.allocation[others[0]] || 0) + (m.allocation[others[1]] || 0);

  m.allocation[changedKey] = val;
  if (otherSum === 0) {
    m.allocation[others[0]] = Math.floor(rem / 2);
    m.allocation[others[1]] = rem - m.allocation[others[0]];
  } else {
    m.allocation[others[0]] = Math.round((m.allocation[others[0]] / otherSum) * rem);
    m.allocation[others[1]] = rem - m.allocation[others[0]];
  }
  saveData();
  renderAll();
}

function updateGlobalParam(key, val) {
  appData[key] = Math.max(0, Number(val) || 0);
  saveData();
  renderAll();
}

function openNewMonthModal() {
  const [y, m] = appData.currentMonth.split('-').map(Number);
  const nextDate = new Date(y, m, 1);
  const nextStr = `${nextDate.getFullYear()}-${String(nextDate.getMonth() + 1).padStart(2, '0')}`;
  document.getElementById('newMonthPicker').value = nextStr;
  openModal('newMonthModal');
}

function createNewMonth() {
  const val = document.getElementById('newMonthPicker').value;
  if (!val) return;
  const [y, m] = val.split('-');
  const label = `Tháng ${Number(m)}/${y}`;
  const clone = document.getElementById('cloneCurrentMonthCheckbox').checked;

  if (appData.months[val]) {
    appData.currentMonth = val;
    closeModal('newMonthModal');
    renderAll();
    showToast(`Đã chuyển sang ${label}`);
    return;
  }

  if (clone) {
    const copy = JSON.parse(JSON.stringify(getActiveMonthObj()));
    copy.label = label;
    appData.months[val] = copy;
  } else {
    appData.months[val] = {
      label,
      incomes: [{ id: 'inc_' + Date.now(), name: 'Lương cứng', amount: 8300000, type: 'fixed' }],
      expenseCategories: [
        {
          id: 'cat_' + Date.now(),
          name: 'Chi tiêu thiết yếu',
          color: '#254EDB',
          open: true,
          items: [{ id: 'exp_' + Date.now(), name: 'Sinh hoạt phí', amount: 3000000, max: 6000000 }]
        }
      ],
      allocation: { longTerm: 45, shortTerm: 33, emergency: 22 }
    };
  }

  appData.currentMonth = val;
  saveData();
  closeModal('newMonthModal');
  renderAll();
  showToast(`Đã tạo ${label}`);
}

// =========================================================================
// 6. XUẤT BÁO CÁO EXCEL (.XLSX)
// =========================================================================
function openExcelModal() {
  const keys = Object.keys(appData.months).sort().reverse();
  if (!selectedExcelMonth || !appData.months[selectedExcelMonth]) {
    selectedExcelMonth = appData.currentMonth;
  }
  const years = [...new Set(keys.map(k => k.split('-')[0]))].sort().reverse();
  if (!selectedExcelYear || !years.includes(selectedExcelYear)) {
    selectedExcelYear = appData.currentMonth.split('-')[0];
  }
  setExcelFilterMode(excelFilterMode);
  openModal('excelModal');
}

function setExcelFilterMode(mode) {
  excelFilterMode = mode;
  document.getElementById('modeTabMonth').classList.toggle('active', mode === 'month');
  document.getElementById('modeTabYear').classList.toggle('active', mode === 'year');
  document.getElementById('optYearlySheetsRow').style.display = mode === 'year' ? 'flex' : 'none';

  const chipsContainer = document.getElementById('excelFilterChips');
  const labelEl = document.getElementById('excelFilterChipsLabel');
  chipsContainer.innerHTML = '';

  const keys = Object.keys(appData.months).sort().reverse();

  if (mode === 'month') {
    labelEl.textContent = 'Bấm chọn tháng cần xuất báo cáo:';
    keys.forEach(k => {
      const met = computeMonthMetrics(k);
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'filter-chip' + (k === selectedExcelMonth ? ' selected' : '');
      chip.innerHTML = `
        <span>📅 ${met.label}</span>
        <small>Thu: ${formatVND(met.totalIncome)} • Dư: ${formatVND(met.netBalance)}</small>
      `;
      chip.onclick = () => {
        selectedExcelMonth = k;
        setExcelFilterMode('month');
      };
      chipsContainer.appendChild(chip);
    });
  } else {
    labelEl.textContent = 'Bấm chọn năm cần xuất báo cáo tổng hợp:';
    const years = [...new Set(keys.map(k => k.split('-')[0]))].sort().reverse();
    years.forEach(yr => {
      const yearMonths = keys.filter(k => k.startsWith(yr + '-'));
      const totalYrSurplus = yearMonths.reduce((s, mk) => s + computeMonthMetrics(mk).netBalance, 0);
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'filter-chip' + (yr === selectedExcelYear ? ' selected' : '');
      chip.innerHTML = `
        <span>📆 Năm ${yr} (${yearMonths.length} tháng dữ liệu)</span>
        <small>Tổng tích lũy: ${formatVND(totalYrSurplus)}</small>
      `;
      chip.onclick = () => {
        selectedExcelYear = yr;
        setExcelFilterMode('year');
      };
      chipsContainer.appendChild(chip);
    });
  }

  updateExcelPreview();
}

function updateExcelPreview() {
  const box = document.getElementById('excelPreviewBox');
  if (excelFilterMode === 'month') {
    const met = computeMonthMetrics(selectedExcelMonth);
    const fileName = `BaoCao_ThuChi_${selectedExcelMonth}.xlsx`;
    box.innerHTML = `
      <div><strong>File sẽ tải xuống:</strong> <code>${fileName}</code></div>
      <div style="margin-top:4px; color:var(--text-secondary);">
        Kỳ báo cáo: <strong>${met.label}</strong> • Tổng thu: <strong>${formatVND(met.totalIncome)}</strong> •
        Tổng chi: <strong>${formatVND(met.totalExpense)}</strong> • Tích lũy: <strong style="color:var(--accent-emerald);">${formatVND(met.netBalance)}</strong>
      </div>
    `;
  } else {
    const monthKeys = Object.keys(appData.months)
      .filter(k => k.startsWith(selectedExcelYear + '-'))
      .sort();
    let sumInc = 0, sumExp = 0, sumSur = 0, sumGold = 0;
    monthKeys.forEach(k => {
      const met = computeMonthMetrics(k);
      sumInc += met.totalIncome;
      sumExp += met.totalExpense;
      sumSur += met.netBalance;
      sumGold += met.goldChiMonthly;
    });
    const fileName = `BaoCao_ThuChi_Nam_${selectedExcelYear}.xlsx`;
    box.innerHTML = `
      <div><strong>File sẽ tải xuống:</strong> <code>${fileName}</code></div>
      <div style="margin-top:4px; color:var(--text-secondary);">
        Phạm vi: <strong>Năm ${selectedExcelYear} (${monthKeys.length} tháng)</strong> •
        Tổng thu: <strong>${formatVND(sumInc)}</strong> • Tổng chi: <strong>${formatVND(sumExp)}</strong> •
        Tích lũy: <strong style="color:var(--accent-emerald);">${formatVND(sumSur)}</strong> (~${sumGold.toFixed(2)} chỉ vàng)
      </div>
    `;
  }
}

function buildSingleMonthDetailRows(monthKey) {
  const m = appData.months[monthKey];
  const met = computeMonthMetrics(monthKey);
  const rows = [
    ['BÁO CÁO THU CHI & THÁP THANH KHOẢN - ' + met.label.toUpperCase()],
    ['Người dùng:', currentUser?.name || '', 'Email:', currentUser?.email || '', 'Giá vàng (₫/chỉ):', appData.goldPricePerChi],
    [],
    ['1. TỔNG HỢP CHỈ SỐ TÀI CHÍNH (KPI)', 'Giá trị (VNĐ)', 'Tỷ lệ / Ghi chú'],
    ['Tổng thu nhập thực nhận', met.totalIncome, `Cố định ${met.fixedRatio.toFixed(1)}% / Biến động ${(100 - met.fixedRatio).toFixed(1)}%`],
    ['  - Thu nhập cố định', met.fixedIncome, 'Lương cứng & phụ cấp cố định'],
    ['  - Thu nhập biến động', met.variableIncome, 'Hoa hồng / thưởng'],
    ['Tổng chi tiêu sinh hoạt', met.totalExpense, `Chiếm ${met.expenseRatio.toFixed(1)}% tổng thu (${met.fixedCoverage.toFixed(1)}% thu cố định)`],
    ['Tiền tích lũy ròng (Dòng tiền tự do)', met.netBalance, `Tỷ lệ tiết kiệm: ${met.savingsRate.toFixed(1)}%`],
    []
  ];

  if (document.getElementById('optIncludePyramid').checked) {
    rows.push(
      ['2. PHÂN BỔ THÁP TÀI SẢN THANH KHOẢN 3 TẦNG', 'Tỷ trọng (%)', 'Số tiền phân bổ (VNĐ)', 'Quy đổi / Mục tiêu'],
      ['Tầng 1: Tài sản dài hạn & Vàng nhẫn 9999', met.alloc.longTerm / 100, met.longTermAmt, `${met.goldChiMonthly.toFixed(3)} chỉ vàng 9999`],
      ['Tầng 2: Tiết kiệm ngắn hạn (1–6 tháng)', met.alloc.shortTerm / 100, met.shortTermAmt, 'Sổ tiết kiệm linh hoạt'],
      ['Tầng 3: Dự phòng khẩn cấp (Tiền mặt 24/7)', met.alloc.emergency / 100, met.emergencyAmt, `Quỹ hiện có: ${formatVND(appData.emergencyFundCurrent)} (${met.emergencyMonths.toFixed(1)} tháng chi)`],
      []
    );
  }

  if (document.getElementById('optIncludeDetails').checked) {
    rows.push(['3. CHI TIẾT KHOẢN THU & CHI TRONG THÁNG', 'Phân loại / Danh mục', 'Số tiền (VNĐ)', 'Hạn mức / Tính chất', 'Tỷ trọng (%)']);
    m.incomes.forEach(inc => {
      rows.push([
        inc.name,
        'Thu nhập',
        Number(inc.amount) || 0,
        inc.type === 'fixed' ? 'Cố định' : 'Biến động',
        met.totalIncome > 0 ? (inc.amount / met.totalIncome) : 0
      ]);
    });
    m.expenseCategories.forEach(cat => {
      cat.items.forEach(item => {
        rows.push([
          item.name,
          cat.name,
          Number(item.amount) || 0,
          `Trần: ${formatVND(item.max || 0)}`,
          met.totalExpense > 0 ? (item.amount / met.totalExpense) : 0
        ]);
      });
    });
  }

  return rows;
}

function executeExcelExport() {
  if (typeof XLSX === 'undefined') {
    showToast('Thư viện Excel đang tải, vui lòng thử lại sau 2 giây.');
    return;
  }

  const wb = XLSX.utils.book_new();

  if (excelFilterMode === 'month') {
    const rows = buildSingleMonthDetailRows(selectedExcelMonth);
    const ws = XLSX.utils.aoa_to_sheet(rows);
    ws['!cols'] = [{ wch: 38 }, { wch: 26 }, { wch: 20 }, { wch: 28 }, { wch: 16 }];
    XLSX.utils.book_append_sheet(wb, ws, `BaoCao_${selectedExcelMonth}`);
    XLSX.writeFile(wb, `BaoCao_ThuChi_${selectedExcelMonth}.xlsx`);
    showToast(`Đã xuất file BaoCao_ThuChi_${selectedExcelMonth}.xlsx`);
  } else {
    const monthKeys = Object.keys(appData.months)
      .filter(k => k.startsWith(selectedExcelYear + '-'))
      .sort();

    const annualRows = [
      [`BÁO CÁO TỔNG HỢP THU CHI & TÍCH SẢN NĂM ${selectedExcelYear}`],
      ['Người dùng:', currentUser?.name || '', 'Email:', currentUser?.email || '', 'Giá vàng (₫/chỉ):', appData.goldPricePerChi],
      [],
      [
        'Kỳ / Tháng', 'Thu Cố Định (VNĐ)', 'Thu Biến Động (VNĐ)', 'Tổng Thu Nhập (VNĐ)',
        'Tổng Chi Tiêu (VNĐ)', 'Tích Lũy Ròng (VNĐ)', 'Tỷ Lệ Tiết Kiệm (%)',
        'Tầng 1: Dài Hạn/Vàng (VNĐ)', 'Quy Đổi Vàng (Chỉ)', 'Tầng 2: Ngắn Hạn (VNĐ)', 'Tầng 3: Dự Phòng (VNĐ)'
      ]
    ];

    let totFixed = 0, totVar = 0, totInc = 0, totExp = 0, totSur = 0, totT1 = 0, totGold = 0, totT2 = 0, totT3 = 0;

    monthKeys.forEach(k => {
      const met = computeMonthMetrics(k);
      totFixed += met.fixedIncome;
      totVar += met.variableIncome;
      totInc += met.totalIncome;
      totExp += met.totalExpense;
      totSur += met.netBalance;
      totT1 += met.longTermAmt;
      totGold += met.goldChiMonthly;
      totT2 += met.shortTermAmt;
      totT3 += met.emergencyAmt;

      annualRows.push([
        met.label, met.fixedIncome, met.variableIncome, met.totalIncome, met.totalExpense,
        met.netBalance, Number((met.savingsRate / 100).toFixed(4)),
        met.longTermAmt, Number(met.goldChiMonthly.toFixed(3)), met.shortTermAmt, met.emergencyAmt
      ]);
    });

    annualRows.push([
      `TỔNG CỘNG NĂM ${selectedExcelYear}`, totFixed, totVar, totInc, totExp, totSur,
      totInc > 0 ? Number((totSur / totInc).toFixed(4)) : 0,
      totT1, Number(totGold.toFixed(3)), totT2, totT3
    ]);

    const wsYear = XLSX.utils.aoa_to_sheet(annualRows);
    wsYear['!cols'] = [
      { wch: 22 }, { wch: 18 }, { wch: 18 }, { wch: 20 }, { wch: 20 },
      { wch: 20 }, { wch: 18 }, { wch: 22 }, { wch: 16 }, { wch: 20 }, { wch: 20 }
    ];
    XLSX.utils.book_append_sheet(wb, wsYear, `TongHop_Nam_${selectedExcelYear}`);

    if (document.getElementById('optSplitMonthlySheets').checked) {
      monthKeys.forEach(k => {
        const mRows = buildSingleMonthDetailRows(k);
        const wsM = XLSX.utils.aoa_to_sheet(mRows);
        wsM['!cols'] = [{ wch: 36 }, { wch: 24 }, { wch: 18 }, { wch: 26 }, { wch: 14 }];
        XLSX.utils.book_append_sheet(wb, wsM, `Thang_${k}`);
      });
    }

    XLSX.writeFile(wb, `BaoCao_ThuChi_Nam_${selectedExcelYear}.xlsx`);
    showToast(`Đã xuất file BaoCao_ThuChi_Nam_${selectedExcelYear}.xlsx`);
  }

  closeModal('excelModal');
}

// =========================================================================
// 7. GEMINI AI PHÂN TÍCH DỮ LIỆU TÀI CHÍNH
// =========================================================================
function scrollToGeminiSection() {
  document.getElementById('geminiAnalystSection').scrollIntoView({ behavior: 'smooth' });
}

function saveGeminiApiKey(val) {
  localStorage.setItem(AI_KEY_STORAGE, val.trim());
  showToast('Đã lưu Gemini API Key trên trình duyệt');
}

function togglePromptPreview() {
  const box = document.getElementById('promptPreviewBox');
  box.style.display = box.style.display === 'none' ? 'block' : 'none';
}

function buildFinancialPromptForGemini() {
  const scope = document.getElementById('aiScopeSelect').value;
  const goldPrice = Number(appData.goldPricePerChi) || 8500000;
  const emergFund = Number(appData.emergencyFundCurrent) || 0;

  if (scope === 'month') {
    const m = getActiveMonthObj();
    const met = computeMonthMetrics(appData.currentMonth);
    const catLines = m.expenseCategories.map(c => {
      const cSum = c.items.reduce((s, it) => s + (Number(it.amount) || 0), 0);
      const itemDetails = c.items.map(it => `${it.name}: ${formatVND(it.amount)} (trần ${formatVND(it.max)})`).join('; ');
      return `- ${c.name}: ${formatVND(cSum)} [${itemDetails}]`;
    }).join('\n');

    return `Bạn là chuyên gia hoạch định tài chính cá nhân tại Việt Nam. Hãy phân tích dữ liệu thu chi và tháp tài sản thanh khoản kỳ ${met.label} của tôi dưới đây:

1. THU NHẬP (${formatVND(met.totalIncome)}):
- Thu cố định: ${formatVND(met.fixedIncome)} (${met.fixedRatio.toFixed(1)}%)
- Thu biến động: ${formatVND(met.variableIncome)} (${(100 - met.fixedRatio).toFixed(1)}%)

2. CHI TIÊU SINH HOẠT (${formatVND(met.totalExpense)} - chiếm ${met.expenseRatio.toFixed(1)}% tổng thu, ${met.fixedCoverage.toFixed(1)}% thu cố định):
${catLines}

3. TÍCH LŨY & THÁP THANH KHOẢN 3 TẦNG (Tiền dư ròng: ${formatVND(met.netBalance)} - Tỷ lệ tiết kiệm ${met.savingsRate.toFixed(1)}%):
- Tầng 1 (Dài hạn / Vàng nhẫn 9999 - ${met.alloc.longTerm}%): ${formatVND(met.longTermAmt)}/tháng (~${met.goldChiMonthly.toFixed(2)} chỉ vàng với giá ${formatVND(goldPrice)}/chỉ).
- Tầng 2 (Tiết kiệm ngắn hạn 1-6 tháng - ${met.alloc.shortTerm}%): ${formatVND(met.shortTermAmt)}/tháng.
- Tầng 3 (Dự phòng khẩn cấp 24/7 - ${met.alloc.emergency}%): ${formatVND(met.emergencyAmt)}/tháng. Quỹ dự phòng hiện có: ${formatVND(emergFund)} (${met.emergencyMonths.toFixed(1)} tháng chi tiêu).

Hãy trình bày ngắn gọn, rõ ràng theo 4 phần:
1. Chấm điểm sức khỏe tài chính (thang 10) & Đánh giá cấu trúc dòng tiền.
2. Điểm mạnh & Điểm nghẽn cần lưu ý trong các khoản chi.
3. Đánh giá lộ trình đạt quỹ dự phòng an toàn (3-6 tháng chi tiêu) & chiến lược gom vàng/tiết kiệm.
4. 3 hành động cụ thể nên áp dụng ngay tháng tới.`;
  } else {
    const yr = appData.currentMonth.split('-')[0];
    const keys = Object.keys(appData.months).filter(k => k.startsWith(yr + '-')).sort();
    const lines = keys.map(k => {
      const met = computeMonthMetrics(k);
      return `- ${met.label}: Thu ${formatVND(met.totalIncome)} | Chi ${formatVND(met.totalExpense)} | Dư ${formatVND(met.netBalance)} (${met.savingsRate.toFixed(1)}%) | Vàng ~${met.goldChiMonthly.toFixed(2)} chỉ`;
    }).join('\n');

    return `Bạn là chuyên gia tài chính cá nhân tại Việt Nam. Hãy phân tích xu hướng dữ liệu thu chi và tích sản năm ${yr} (${keys.length} tháng dữ liệu):

DỮ LIỆU CÁC THÁNG NĂM ${yr}:
${lines}

THÔNG SỐ TÀI SẢN HIỆN TẠI:
- Quỹ dự phòng khẩn cấp hiện có: ${formatVND(emergFund)}
- Giá vàng nhẫn 9999 tham chiếu: ${formatVND(goldPrice)}/chỉ

Hãy phân tích:
1. Xu hướng biến động thu nhập, chi tiêu và tỷ lệ tiết kiệm qua các tháng.
2. Hiệu quả phân bổ 3 tầng thanh khoản và tốc độ tích lũy tài sản ròng.
3. Cảnh báo rủi ro (nếu có) và 3 đề xuất tối ưu cho năm tiếp theo.`;
  }
}

function refreshDiagnosticsAndPrompt() {
  const met = computeMonthMetrics(appData.currentMonth);
  const grid = document.getElementById('instantDiagnosticsGrid');

  let savStatus = 'Tốt (Đạt chuẩn ≥ 25%)';
  let savColor = 'var(--accent-emerald)';
  if (met.savingsRate < 15) {
    savStatus = 'Cảnh báo (Dưới 15%)';
    savColor = 'var(--accent-rose)';
  } else if (met.savingsRate < 25) {
    savStatus = 'Khá (Nên nâng lên 25–30%)';
    savColor = 'var(--accent-amber)';
  }

  const targetEmergency3M = met.totalExpense * 3;
  const gapEmergency = Math.max(0, targetEmergency3M - (Number(appData.emergencyFundCurrent) || 0));
  const monthsToGoal = met.emergencyAmt > 0 ? Math.ceil(gapEmergency / met.emergencyAmt) : '∞';
  const fixedSafe = met.totalExpense <= met.fixedIncome;

  const m = getActiveMonthObj();
  let topCatName = 'Chưa có';
  let topCatVal = 0;
  m.expenseCategories.forEach(c => {
    const s = c.items.reduce((acc, it) => acc + (Number(it.amount) || 0), 0);
    if (s > topCatVal) {
      topCatVal = s;
      topCatName = c.name;
    }
  });

  grid.innerHTML = `
    <div class="diag-item">
      <div class="diag-item-title">TỶ LỆ TÍCH LŨY RÒNG</div>
      <div class="diag-item-val" style="color:${savColor};">${met.savingsRate.toFixed(1)}% • ${savStatus}</div>
      <div class="diag-item-desc">Tích lũy ${formatVND(met.netBalance)} / tháng</div>
    </div>
    <div class="diag-item">
      <div class="diag-item-title">ĐỆM DỰ PHÒNG KHẨN CẤP</div>
      <div class="diag-item-val">${met.emergencyMonths.toFixed(1)} / 3.0 tháng chi tiêu</div>
      <div class="diag-item-desc">${gapEmergency > 0 ? `Cần thêm ${formatVND(gapEmergency)} (~${monthsToGoal} tháng)` : 'Đã đạt mốc an toàn 3 tháng!'}</div>
    </div>
    <div class="diag-item">
      <div class="diag-item-title">ĐỘ AN TOÀN LƯƠNG CỨNG</div>
      <div class="diag-item-val" style="color:${fixedSafe ? 'var(--accent-emerald)' : 'var(--accent-rose)'};">
        ${fixedSafe ? 'An toàn (Chi < Thu cố định)' : 'Vượt thu cố định'}
      </div>
      <div class="diag-item-desc">Chi tiêu chiếm ${met.fixedCoverage.toFixed(1)}% lương cứng &amp; phụ cấp</div>
    </div>
    <div class="diag-item">
      <div class="diag-item-title">NHÓM CHI LỚN NHẤT</div>
      <div class="diag-item-val">${escapeHtml(topCatName)}</div>
      <div class="diag-item-desc">${formatVND(topCatVal)} (${met.totalExpense > 0 ? ((topCatVal / met.totalExpense) * 100).toFixed(1) : 0}% tổng chi)</div>
    </div>
  `;

  document.getElementById('geminiPromptTextarea').value = buildFinancialPromptForGemini();
  const savedKey = localStorage.getItem(AI_KEY_STORAGE) || '';
  if (savedKey && !document.getElementById('geminiApiKeyInput').value) {
    document.getElementById('geminiApiKeyInput').value = savedKey;
  }
}

function copyGeminiPrompt() {
  const promptText = buildFinancialPromptForGemini();
  navigator.clipboard.writeText(promptText).then(() => {
    showToast('Đã sao chép Prompt phân tích! Bạn có thể dán trực tiếp vào Gemini.');
  });
}

function simpleMarkdownToHtml(md) {
  let html = escapeHtml(md);
  html = html.replace(/^### (.*$)/gim, '<h3>$1</h3>');
  html = html.replace(/^## (.*$)/gim, '<h3>$1</h3>');
  html = html.replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/^\* (.*$)/gim, '<li>$1</li>');
  html = html.replace(/^- (.*$)/gim, '<li>$1</li>');
  html = html.replace(/(<li>.*<\/li>)/gms, '<ul>$1</ul>');
  html = html.replace(/<\/ul>\s*<ul>/g, '');
  html = html.replace(/\n\n/g, '<br/><br/>');
  html = html.replace(/\n/g, '<br/>');
  return html;
}

async function runGeminiAIAnalysis() {
  const apiKey = document.getElementById('geminiApiKeyInput').value.trim() || localStorage.getItem(AI_KEY_STORAGE);
  const outputBox = document.getElementById('geminiOutputBox');
  const btn = document.getElementById('runGeminiBtn');

  if (!apiKey) {
    copyGeminiPrompt();
    outputBox.innerHTML = `
      <div style="padding:8px; background:var(--amber-soft); border:1px solid #FDE68A; border-radius:10px; color:#92400E;">
        <strong>Chưa nhập Gemini API Key:</strong> Đã tự động <strong>sao chép toàn bộ Prompt phân tích số liệu</strong> vào bộ nhớ tạm. Bạn chỉ cần mở Gemini và nhấn <code>Ctrl + V</code>, hoặc dán API Key vào ô phía trên!
      </div>
    `;
    return;
  }

  const model = document.getElementById('geminiModelSelect').value || 'gemini-2.5-flash';
  const promptText = buildFinancialPromptForGemini();

  btn.disabled = true;
  btn.textContent = '⏳ Gemini đang phân tích...';
  outputBox.innerHTML = `<div style="color:var(--ai-indigo); font-weight:600;">✨ Gemini AI đang tổng hợp dòng tiền và tính toán phương án tối ưu...</div>`;

  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: promptText }] }],
        generationConfig: { temperature: 0.4 }
      })
    });

    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error?.message || 'Lỗi kết nối Gemini API');
    }

    const reply = data.candidates?.[0]?.content?.parts?.[0]?.text || 'Không nhận được phản hồi từ Gemini.';
    outputBox.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px; padding-bottom:8px; border-bottom:1px solid var(--border);">
        <span class="badge badge-ai">✨ Báo cáo phân tích bởi ${model}</span>
        <small style="color:var(--text-muted);">${new Date().toLocaleTimeString('vi-VN')}</small>
      </div>
      <div>${simpleMarkdownToHtml(reply)}</div>
    `;
    showToast('Gemini AI đã phân tích xong!');
  } catch (err) {
    outputBox.innerHTML = `
      <div style="color:var(--accent-rose); font-weight:600;">
        Không thể gọi Gemini API: ${escapeHtml(err.message)}
      </div>
    `;
  } finally {
    btn.disabled = false;
    btn.textContent = '✨ Phân tích bằng Gemini AI';
  }
}

// =========================================================================
// 8. CHỨC NĂNG DÀNH RIÊNG CHO ADMIN (XEM DANH SÁCH USER TRÊN DRIVE ADMIN)
// =========================================================================
function openAdminModal() {
  if (!isAdminUser()) return;
  openModal('adminModal');
  fetchAdminUsersList();
}

async function fetchAdminUsersList() {
  if (!isAdminUser()) return;
  const tbody = document.getElementById('adminUsersTableBody');

  if (!isGasConfigured()) {
    tbody.innerHTML = `<tr><td colspan="4" style="color:var(--accent-amber);">Chưa cấu hình <code>GAS_WEBAPP_URL</code> trong file <code>app.js</code>.</td></tr>`;
    return;
  }

  tbody.innerHTML = `<tr><td colspan="4" style="text-align:center;">⏳ Đang tải danh sách từ Drive Admin...</td></tr>`;

  try {
    const res = await fetch(APP_CONFIG.GAS_WEBAPP_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        action: 'admin_list_users',
        idToken: currentUser.idToken
      })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Không có quyền truy cập');

    if (data.folderUrl) {
      document.getElementById('adminDriveFolderLink').href = data.folderUrl;
    }

    const users = data.users || [];
    if (users.length === 0) {
      tbody.innerHTML = `<tr><td colspan="4" style="text-align:center;">Chưa có người dùng nào đăng nhập.</td></tr>`;
      return;
    }

    tbody.innerHTML = users.map(u => `
      <tr>
        <td><strong>${escapeHtml(u.name)}</strong></td>
        <td><code>${escapeHtml(u.email)}</code></td>
        <td>${u.lastLogin ? new Date(u.lastLogin).toLocaleString('vi-VN') : '-'}</td>
        <td><code>${escapeHtml(u.dataFileName || '')}</code></td>
      </tr>
    `).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="4" style="color:var(--accent-rose);">Lỗi: ${escapeHtml(err.message)}</td></tr>`;
  }
}

// =========================================================================
// 9. TIỆN ÍCH MODAL & KHỞI TẠO KHI MỞ TRANG
// =========================================================================
function openModal(id) {
  document.getElementById(id).classList.add('open');
}

function closeModal(id) {
  document.getElementById(id).classList.remove('open');
}

window.addEventListener('DOMContentLoaded', () => {
  initGoogleSignIn();

  // Khôi phục phiên đăng nhập nếu người dùng vừa F5 tải lại trang
  const savedSession = sessionStorage.getItem(SESSION_USER_KEY);
  if (savedSession) {
    try {
      currentUser = JSON.parse(savedSession);
      if (currentUser?.email) {
        enterAuthenticatedApp();
      }
    } catch (e) {
      sessionStorage.removeItem(SESSION_USER_KEY);
    }
  }
});
