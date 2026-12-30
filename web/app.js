(function () {
  'use strict';

  var SDK = window.GsHubPlugin;
  var API_BASE = '/api/qqbotuid';
  var POLL_INTERVAL_MS = 2000;
  var panelController;
  var errorController;
  var decorController;
  var pushController;
  var activePage = 'bots';
  var state = {
    bots: [],
    saved: '',
    expanded: new Set(),
  };
  var bind = {
    taskId: '',
    timer: null,
    busy: false,
  };
  var manual = {
    mode: 'WebSocket',
    busy: false,
  };
  var detail = {
    appid: '',
  };
  var confirmBox = {
    onOk: null,
  };

  var $ = function (id) { return document.getElementById(id); };
  function on(id, type, handler, capture) {
    var el = $(id);
    if (el) el.addEventListener(type, handler, capture === true);
  }
  var botList = $('botList');
  var saveDock = $('saveDock');
  var toastEl = $('toast');

  function escapeHtml(value) {
    return String(value === null || value === undefined ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function token() {
    if (SDK && SDK.token) return SDK.token;
    try {
      return localStorage.getItem('auth_token') || localStorage.getItem('token') || '';
    } catch (err) {
      return '';
    }
  }

  async function request(path, options) {
    var opts = options || {};
    var headers = Object.assign({}, opts.headers || {});
    if (opts.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
    var auth = token();
    if (auth && !headers.Authorization) headers.Authorization = 'Bearer ' + auth;
    var response = await fetch(API_BASE + path, Object.assign({}, opts, { headers: headers, credentials: 'same-origin' }));
    var body = await response.json().catch(function () { return {}; });
    if (response.status === 401) throw new Error('未授权，请先在 WebConsole 登录');
    if (!response.ok || body.status !== 0) throw new Error(body.msg || '请求失败（' + response.status + '）');
    return body.data;
  }

  function call(path, options) {
    var opts = Object.assign({}, options || {});
    if (opts.body) {
      opts.headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
    }
    return SDK && SDK.api ? SDK.api(API_BASE + path, opts) : request(path, opts);
  }

  var api = call;

  function showToast(text, isError) {
    toastEl.textContent = text || '';
    toastEl.classList.toggle('error', Boolean(isError));
    toastEl.classList.add('show');
    clearTimeout(showToast.timer);
    showToast.timer = setTimeout(function () { toastEl.classList.remove('show'); }, 2400);
  }

  function snapshot() {
    return JSON.stringify(state.bots.map(function (bot) {
      return {
        appid: bot.appid || '',
        enabled: Boolean(bot.enabled),
        mode: bot.mode || 'WebSocket',
      };
    }));
  }

  function updateDirty() {
    var dirty = state.saved !== '' && snapshot() !== state.saved;
    saveDock.classList.toggle('hidden', !dirty || activePage !== 'bots');
  }

  function renderCount() {
    var enabled = state.bots.filter(function (bot) { return bot.enabled; }).length;
    $('botCount').textContent = enabled + ' 个已启用';
    $('footerStatus').textContent = state.bots.length
      ? '已启用 ' + enabled + ' / ' + state.bots.length + ' 个 Bot'
      : '还没有配置 Bot';
  }

  function modeTag(mode) {
    return '<span class="tag">' + escapeHtml(mode || 'WebSocket') + '</span>';
  }

  var MODES = ['WebSocket', 'Webhook'];

  function modeSelect(mode) {
    var current = MODES.indexOf(mode) >= 0 ? mode : MODES[0];
    var items = MODES.map(function (value) {
      return '<li role="option" data-value="' + value + '" aria-selected="' + (value === current) + '">'
        + value + '</li>';
    }).join('');
    return '<div class="select" data-select="mode">' +
      '  <button class="select-btn" type="button" aria-haspopup="listbox" aria-expanded="false">' +
      '    <span class="select-value">' + escapeHtml(current) + '</span>' +
      '    <span class="select-caret" aria-hidden="true"></span>' +
      '  </button>' +
      '  <ul class="select-menu" role="listbox">' + items + '</ul>' +
      '</div>';
  }

  function renderBots() {
    if (panelController) {
      panelController.setBots(state.bots);
      if (activePage === 'panels') panelController.open();
    }
    if (decorController) decorController.setBots(state.bots);
    if (pushController) pushController.setBots(state.bots);
    if (!state.bots.length) {
      botList.innerHTML = '<div class="empty">还没有 Bot。点右上角「手动添加」填写 QQ 号 / AppID / Secret，'
        + '或点「扫码添加」用手机 QQ 授权后自动写入。</div>';
      renderCount();
      updateDirty();
      return;
    }

    botList.innerHTML = state.bots.map(function (bot, index) {
      var name = bot.bot_name || bot.appid || '未命名 Bot';
      var initial = String(name).trim().slice(0, 1).toUpperCase() || 'Q';
      var expanded = state.expanded.has(bot.appid || index);
      var avatar = '<span class="bot-avatar">' +
        (bot.avatar ? '<img src="' + escapeHtml(bot.avatar) + '" alt="" loading="lazy" referrerpolicy="no-referrer" />' : '') +
        '<i>' + escapeHtml(initial) + '</i></span>';
      return '' +
        '<article class="bot-card' + (expanded ? ' expanded' : '') + '" data-index="' + index + '">' +
        avatar +
        '  <div>' +
        '    <div class="bot-title">' + escapeHtml(name) +
        '      <span class="tag ' + (bot.enabled ? 'enabled' : 'disabled') + '">' + (bot.enabled ? '已启用' : '已停用') + '</span>' +
        modeTag(bot.mode) +
        '    </div>' +
        '    <div class="bot-meta">' +
        '      <span>AppID: <code>' + escapeHtml(bot.appid || '--') + '</code></span>' +
        (bot.uin
          ? '      <span>QQ: <code>' + escapeHtml(bot.uin) + '</code></span>'
          : '') +
        '    </div>' +
        '  </div>' +
        '  <div class="bot-actions">' +
        '    <button class="icon-action" type="button" data-action="delete" title="删除机器人" aria-label="删除机器人">' +
        '      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 7h15" /><path d="M9.5 7V4.8h5V7" /><path d="M6.6 7l.9 12.2h9L17.4 7" /><path d="M10.4 10.6v5.6" /><path d="M13.6 10.6v5.6" /></svg>' +
        '    </button>' +
        '    <button class="settings-btn' + (expanded ? ' active' : '') + '" type="button" data-action="settings" title="连接设置" aria-label="连接设置">⚙</button>' +
        '    <label class="toggle"><input type="checkbox" data-field="enabled"' + (bot.enabled ? ' checked' : '') + ' /><i></i></label>' +
        '  </div>' +
        '  <div class="bot-options">' +
        '    <div class="field"><span>运行模式</span>' + modeSelect(bot.mode) + '</div>' +
        '  </div>' +
        '</article>';
    }).join('');

    renderCount();
    updateDirty();
  }

  async function load(silent) {
    var button = $('refreshBtn');
    button.disabled = true;
    try {
      var data = await api('/bots');
      state.bots = (data && data.bots) || [];
      state.saved = snapshot();
      renderBots();
      if (!silent) showToast('已刷新');
    } catch (err) {
      showToast(err.message || '读取失败', true);
    } finally {
      button.disabled = false;
    }
  }

  function closeSelects(except) {
    Array.prototype.forEach.call(botList.querySelectorAll('.select.open'), function (el) {
      if (el === except) return;
      el.classList.remove('open');
      var btn = el.querySelector('.select-btn');
      if (btn) btn.setAttribute('aria-expanded', 'false');
    });
  }

  function handleSelectClick(event) {
    var box = event.target.closest('.select');
    if (!box) return false;
    var btn = event.target.closest('.select-btn');
    if (btn) {
      var open = !box.classList.contains('open');
      closeSelects(box);
      box.classList.toggle('open', open);
      btn.setAttribute('aria-expanded', String(open));
      return true;
    }
    var option = event.target.closest('li[data-value]');
    if (!option) return true;
    var card = box.closest('.bot-card');
    var bot = card && state.bots[Number(card.dataset.index)];
    if (bot) {
      bot.mode = option.dataset.value;
      box.querySelector('.select-value').textContent = bot.mode;
      Array.prototype.forEach.call(box.querySelectorAll('li'), function (li) {
        li.setAttribute('aria-selected', String(li === option));
      });
      updateDirty();
    }
    closeSelects(null);
    return true;
  }

  function openConfirm(opts) {
    $('confirmTitle').textContent = opts.title || '确认操作';
    $('confirmSubtitle').textContent = opts.subtitle || '';
    $('confirmSubtitle').hidden = !opts.subtitle;
    $('confirmText').textContent = opts.text || '';
    $('confirmHint').textContent = opts.hint || '';
    $('confirmHint').hidden = !opts.hint;
    $('confirmOk').textContent = opts.okText || '确定';
    confirmBox.onOk = opts.onOk || null;
    $('confirmModal').hidden = false;
    document.body.classList.add('modal-open');
    $('confirmOk').focus();
  }

  function closeConfirm() {
    confirmBox.onOk = null;
    $('confirmOk').disabled = false;
    $('confirmModal').hidden = true;
    if ($('bindModal').hidden && $('manualModal').hidden && $('detailModal').hidden) document.body.classList.remove('modal-open');
  }

  async function runConfirm() {
    var task = confirmBox.onOk;
    if (!task) return;
    var button = $('confirmOk');
    button.disabled = true;
    try {
      await task();
    } finally {
      closeConfirm();
    }
  }

  async function removeBot(bot, name) {
    try {
      var data = await api('/bots/' + encodeURIComponent(bot.appid), { method: 'DELETE' });
      if (detail.appid === bot.appid) closeDetail();
      state.expanded.delete(bot.appid);
      state.bots = (data && data.bots) || [];
      state.saved = snapshot();
      renderBots();
      showToast(data && data.reloaded === false ? '已删除 ' + name + '，重启核心后生效' : '已删除 ' + name);
    } catch (err) {
      showToast(err.message || '删除失败', true);
    }
  }

  function deleteBot(bot) {
    var name = bot.bot_name || bot.appid || '未命名 Bot';
    var dirty = state.saved !== '' && snapshot() !== state.saved;
    openConfirm({
      title: '删除机器人',
      subtitle: '删除后不可撤销，需要重新扫码或手动添加才能加回来',
      text: '确定要删除「' + name + '」吗？它的 AppID / Secret 和机器人资料会一起移除。',
      hint: dirty ? '当前还有未保存的修改，删除后这些修改也会一并丢弃。' : '',
      okText: '删除',
      onOk: function () { return removeBot(bot, name); },
    });
  }

  on('botList', 'click', function (event) {
    var card = event.target.closest('.bot-card');
    if (!card) return;
    var bot = state.bots[Number(card.dataset.index)];
    if (handleSelectClick(event)) return;
    if (event.target.closest('[data-action="delete"]')) {
      if (bot) deleteBot(bot);
      return;
    }
    if (event.target.closest('[data-action="settings"]')) {
      var key = bot && (bot.appid || card.dataset.index);
      if (state.expanded.has(key)) state.expanded.delete(key);
      else state.expanded.add(key);
      card.classList.toggle('expanded');
      event.target.closest('button').classList.toggle('active', card.classList.contains('expanded'));
      return;
    }
    if (event.target.closest('input, label, button, a, .field')) return;
    if (bot) openDetail(bot.appid);
  });

  on('botList', 'input', function (event) {
    var field = event.target.dataset.field;
    if (!field) return;
    var card = event.target.closest('.bot-card');
    if (!card) return;
    var bot = state.bots[Number(card.dataset.index)];
    if (!bot) return;
    bot[field] = event.target.type === 'checkbox' ? event.target.checked : event.target.value;
    if (field === 'enabled') renderBots();
    else updateDirty();
  });

  on('botList', 'error', function (event) {
    var img = event.target;
    if (img && img.tagName === 'IMG') img.remove();
  }, true);

  on('refreshBtn', 'click', function () { load(false); });

  on('saveBtn', 'click', async function () {
    var button = $('saveBtn');
    button.disabled = true;
    try {
      var data = await api('/bots', { method: 'POST', body: JSON.stringify({ bots: state.bots }) });
      state.bots = (data && data.bots) || state.bots;
      state.saved = snapshot();
      renderBots();
      showToast(data && data.reloaded === false ? '已保存，重启核心后生效' : '已保存并生效');
    } catch (err) {
      showToast(err.message || '保存失败', true);
    } finally {
      button.disabled = false;
    }
  });

  function detailLine(label, value) {
    if (!value) return '';
    return '<span class="detail-line"><i>' + escapeHtml(label) + '</i><code>' + escapeHtml(value) + '</code></span>';
  }

  function renderDetail(bot) {
    var name = bot.bot_name || bot.appid || '未命名 Bot';
    var initial = String(name).trim().slice(0, 1).toUpperCase() || 'Q';
    var lines = detailLine('AppID', bot.appid)
      + detailLine('QQ', bot.uin)
      + detailLine('Bot ID', bot.bot_id)
      + detailLine('Union OpenID', bot.union_openid);
    var qrs = (bot.qrcodes || []).filter(function (item) { return item.qr; }).map(function (item) {
      return '<div class="detail-qr-item">' +
        '<span class="detail-qr-label">' + escapeHtml(item.label) + '</span>' +
        '<img class="detail-qr-img" src="' + escapeHtml(item.qr) + '" alt="' + escapeHtml(item.label) + '二维码" />' +
        '<a class="detail-qr-link" href="' + escapeHtml(item.url) + '" target="_blank" rel="noreferrer">打开链接</a>' +
        '</div>';
    }).join('');
    return '' +
      '<div class="detail-head">' +
      '  <span class="detail-avatar">' +
      (bot.avatar
        ? '<img class="detail-avatar-img" src="' + escapeHtml(bot.avatar) + '" alt="" referrerpolicy="no-referrer" />'
        : '') +
      '    <i>' + escapeHtml(initial) + '</i>' +
      '  </span>' +
      '  <div class="detail-ident">' +
      '    <h3>' + escapeHtml(name) + '</h3>' +
      lines +
      '  </div>' +
      '</div>' +
      (bot.description ? '<p class="detail-desc">' + escapeHtml(bot.description) + '</p>' : '') +
      (qrs
        ? '<section class="detail-qr"><h4>二维码</h4><div class="detail-qr-grid">' + qrs + '</div></section>'
        : '');
  }

  function setDetailBody(html) {
    $('detailBody').innerHTML = html;
  }

  async function openDetail(appid) {
    if (!appid) return;
    detail.appid = appid;
    $('detailModal').hidden = false;
    document.body.classList.add('modal-open');
    setDetailBody('<div class="detail-loading">正在读取机器人资料…</div>');
    try {
      var data = await api('/bots/' + encodeURIComponent(appid));
      if (detail.appid !== appid) return;
      setDetailBody(renderDetail(data || {}));
    } catch (err) {
      if (detail.appid !== appid) return;
      setDetailBody('<div class="detail-loading">读取失败：' + escapeHtml(err.message || '未知错误') + '</div>');
    }
  }

  function closeDetail() {
    detail.appid = '';
    $('detailModal').hidden = true;
    document.body.classList.remove('modal-open');
  }
  function setBindStatus(text, tone) {
    var el = $('bindStatus');
    el.textContent = text || '';
    el.className = 'bind-status' + (tone ? ' ' + tone : '');
  }

  function stopPolling() {
    if (bind.timer) {
      clearInterval(bind.timer);
      bind.timer = null;
    }
  }

  function resetBindView() {
    bind.taskId = '';
    $('qrImg').hidden = true;
    $('qrImg').removeAttribute('src');
    $('qrImg').classList.remove('stale');
    $('bindPlaceholder').hidden = false;
    $('bindPlaceholder').textContent = '正在生成二维码…';
    $('bindLink').hidden = true;
    $('bindLink').removeAttribute('href');
    $('regenBind').disabled = true;
  }

  async function pollBind() {
    if (!bind.taskId || bind.busy) return;
    bind.busy = true;
    try {
      var data = await api('/bind/poll', { method: 'POST', body: JSON.stringify({ task_id: bind.taskId }) });
      if (data.status === 'completed') {
        stopPolling();
        bind.taskId = '';
        var extra = data.reloaded === false ? '，请重启核心后生效' : '，已在核心中生效';
        setBindStatus('绑定成功：' + data.appid + extra, 'done');
        showToast((data.created ? '已添加机器人 ' : '已更新机器人 ') + data.appid);
        await load(true);
        setTimeout(function () {
          closeBind();
          load(true);
        }, 1600);
      } else if (data.status === 'expired' || data.status === 'not_found') {
        stopPolling();
        bind.taskId = '';
        $('qrImg').classList.add('stale');
        setBindStatus(data.message || '二维码已过期，请重新生成', 'error');
        $('regenBind').disabled = false;
      } else if (data.status === 'error') {
        stopPolling();
        bind.taskId = '';
        setBindStatus(data.message || '查询绑定结果失败', 'error');
        $('regenBind').disabled = false;
      }
    } catch (err) {
      setBindStatus(err.message || '查询失败，稍后自动重试', 'error');
    } finally {
      bind.busy = false;
    }
  }

  async function startBind() {
    stopPolling();
    resetBindView();
    setBindStatus('正在向 QQ 申请绑定二维码…');
    try {
      var data = await api('/bind/create', { method: 'POST' });
      bind.taskId = data.task_id;
      $('qrImg').src = data.qr_data_url;
      $('qrImg').hidden = false;
      $('bindPlaceholder').hidden = true;
      $('bindLink').href = data.url;
      $('bindLink').hidden = false;
      $('regenBind').disabled = false;
      setBindStatus('等待扫码：用手机 QQ 扫描上面的二维码并在手机上确认', 'waiting');
      bind.timer = setInterval(pollBind, POLL_INTERVAL_MS);
    } catch (err) {
      $('bindPlaceholder').textContent = '二维码生成失败';
      setBindStatus(err.message || '生成二维码失败', 'error');
      $('regenBind').disabled = false;
    }
  }

  function openBind() {
    $('bindModal').hidden = false;
    document.body.classList.add('modal-open');
    startBind();
  }

  function closeBind() {
    stopPolling();
    bind.taskId = '';
    $('bindModal').hidden = true;
    if ($('manualModal').hidden && $('detailModal').hidden && $('confirmModal').hidden) {
      document.body.classList.remove('modal-open');
    }
  }

  function setManualError(text) {
    var el = $('manualError');
    el.textContent = text || '';
    el.hidden = !text;
  }

  function renderManualMode() {
    if (!window.QQBotSelect) return;
    window.QQBotSelect(
      $('manualModeSelect'),
      [['WebSocket', 'WebSocket'], ['Webhook', 'Webhook']],
      manual.mode,
      function (value) { manual.mode = value; },
      '运行模式'
    );
  }

  function openManual() {
    if (manual.busy) return;
    $('manualForm').reset();
    manual.mode = 'WebSocket';
    renderManualMode();
    setManualError('');
    $('manualModal').hidden = false;
    document.body.classList.add('modal-open');
    $('manualAppid').focus();
  }

  function closeManual(force) {
    if (manual.busy && force !== true) return;
    $('manualModal').hidden = true;
    if ($('bindModal').hidden && $('detailModal').hidden && $('confirmModal').hidden) {
      document.body.classList.remove('modal-open');
    }
  }

  async function submitManual(event) {
    event.preventDefault();
    if (manual.busy) return;
    var appid = $('manualAppid').value.trim();
    var secret = $('manualSecret').value.trim();
    var botName = $('manualName').value.trim();
    if (!appid) {
      setManualError('请填写 AppID');
      $('manualAppid').focus();
      return;
    }
    if (!secret) {
      setManualError('请填写密钥 Secret');
      $('manualSecret').focus();
      return;
    }
    setManualError('');
    manual.busy = true;
    var button = $('manualSubmit');
    button.disabled = true;
    button.textContent = '添加中…';
    try {
      var data = await api('/bots/manual', {
        method: 'POST',
        body: JSON.stringify({
          appid: appid,
          secret: secret,
          bot_name: botName,
          mode: manual.mode,
          enabled: $('manualEnabled').checked,
        }),
      });
      state.bots = (data && data.bots) || [];
      state.saved = snapshot();
      renderBots();
      $('manualSecret').value = '';
      closeManual(true);
      var tips = [(data.created ? '已添加机器人 ' : '已更新机器人 ') + data.appid];
      var incomplete = false;
      if (!data.uin) {
        tips.push('未能获取机器人 QQ 号，请确认 AppID / Secret');
        incomplete = true;
      } else if (data.profile_ok === false) {
        tips.push('未能获取完整资料，请确认 AppID / Secret');
        incomplete = true;
      }
      if (data.reloaded === false) {
        tips.push('请重启核心后生效');
        incomplete = true;
      }
      showToast(tips.join('；'), incomplete);
    } catch (err) {
      setManualError(err.message || '添加失败，请稍后重试');
      showToast(err.message || '添加失败', true);
    } finally {
      manual.busy = false;
      button.disabled = false;
      button.textContent = '添加机器人';
    }
  }

  on('openManualBtn', 'click', openManual);
  on('closeManual', 'click', function () { closeManual(); });
  on('cancelManual', 'click', function () { closeManual(); });
  on('manualForm', 'submit', submitManual);
  on('manualModal', 'click', function (event) {
    if (event.target.dataset.close) closeManual();
  });
  on('openBindBtn', 'click', openBind);
  on('regenBind', 'click', startBind);
  on('closeBind', 'click', closeBind);
  on('bindModal', 'click', function (event) {
    if (event.target.dataset.close) closeBind();
  });
  on('closeDetail', 'click', closeDetail);
  on('detailModal', 'click', function (event) {
    if (event.target.dataset.close) closeDetail();
  });
  on('confirmOk', 'click', runConfirm);
  on('confirmCancel', 'click', closeConfirm);
  on('closeConfirm', 'click', closeConfirm);
  on('confirmModal', 'click', function (event) {
    if (event.target.dataset.close) closeConfirm();
  });
  on('detailBody', 'error', function (event) {
    var img = event.target;
    if (img && img.tagName === 'IMG' && img.classList.contains('detail-avatar-img')) img.remove();
  }, true);
  document.addEventListener('click', function (event) {
    if (!event.target.closest('.select')) closeSelects(null);
  });
  document.addEventListener('keydown', function (event) {
    if (event.key !== 'Escape') return;
    if (!$('confirmModal').hidden) closeConfirm();
    else if (!$('bindModal').hidden) closeBind();
    else if (!$('manualModal').hidden) closeManual();
    else if (!$('detailModal').hidden) closeDetail();
    else closeSelects(null);
  });

  panelController = window.QQBotPanels({ api: api, toast: showToast, confirm: openConfirm });
  errorController = window.QQBotErrors({ api: api, toast: showToast });
  decorController = window.QQBotDecoration({ api: api, toast: showToast, confirm: openConfirm });
  pushController = window.QQBotPush({ api: api, toast: showToast, confirm: openConfirm });

  var PAGE_TITLES = {
    bots: ['Bot 管理', '管理接入早柚核心的 QQ 官方机器人'],
    errors: ['错误统计', '查看 QQ API 请求失败记录与错误类型'],
    panels: ['指令面板', '按机器人和场景配置 QQ 官方指令面板'],
    decoration: ['消息追加', '配置每条消息自动追加的按钮、底部内容与自动建议'],
    push: ['批量推送', '导入好友列表或选择群聊，向目标批量发送主动消息'],
  };
  var PAGE_NAV = {
    bots: 'navBots',
    errors: 'navErrors',
    panels: 'navPanels',
    decoration: 'navDecoration',
    push: 'navPush',
  };
  var PAGE_KEY = 'qqbotuid.page';

  function savePage(page) {
    try {
      localStorage.setItem(PAGE_KEY, page);
    } catch (err) {
    }
  }

  function savedPage() {
    try {
      var page = localStorage.getItem(PAGE_KEY);
      return page && PAGE_TITLES[page] ? page : 'bots';
    } catch (err) {
      return 'bots';
    }
  }

  function doSwitchPage(page) {
    activePage = page;
    savePage(page);
    Object.keys(PAGE_NAV).forEach(function (name) {
      $('page-' + name).classList.toggle('active', name === page);
      var nav = $(PAGE_NAV[name]);
      nav.classList.toggle('active', name === page);
      if (name === page) {
        nav.setAttribute('aria-current', 'page');
        if (nav.scrollIntoView) nav.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      } else {
        nav.removeAttribute('aria-current');
      }
    });
    var inner = document.querySelector('.inner');
    inner.classList.toggle('panel-wide', page === 'panels');
    inner.classList.toggle('error-wide', page === 'errors');
    inner.classList.toggle('decoration-wide', page === 'decoration');
    inner.classList.toggle('push-wide', page === 'push');
    $('botActions').hidden = page !== 'bots';
    $('pageTitle').textContent = PAGE_TITLES[page][0];
    $('pageSubtitle').textContent = PAGE_TITLES[page][1];
    var mainEl = document.querySelector('.main');
    if (mainEl) mainEl.scrollTop = 0;
    updateDirty();
    if (page === 'panels') panelController.open();
    if (page === 'decoration') decorController.open();
    if (page === 'errors') errorController.open();
    if (page === 'push') pushController.open();
  }

  function switchPage(page) {
    if (panelController.busy() || decorController.busy()) {
      showToast('配置请求尚未结束，请稍候');
      return;
    }
    if (activePage === 'decoration' && page !== 'decoration' && decorController.dirty()) {
      openConfirm({
        title: '放弃未提交的修改？',
        text: '消息追加配置有未保存的修改，离开后这些修改会丢失。',
        okText: '放弃修改',
        onOk: function () { doSwitchPage(page); },
      });
      return;
    }
    doSwitchPage(page);
  }
  on('navBots', 'click', function () { switchPage('bots'); });
  on('navErrors', 'click', function () { switchPage('errors'); });
  on('navPanels', 'click', function () { switchPage('panels'); });
  on('navDecoration', 'click', function () { switchPage('decoration'); });
  on('navPush', 'click', function () { switchPage('push'); });

  var THEME_KEY = 'qqbotuid.theme';
  var themeMode = 'global';
  try {
    var savedTheme = localStorage.getItem(THEME_KEY);
    if (savedTheme === 'light' || savedTheme === 'dark') themeMode = savedTheme;
  } catch (err) {
    themeMode = 'global';
  }

  function applyPageTheme() {
    var mode = themeMode === 'global' ? (SDK ? SDK.theme : 'light') : themeMode;
    document.documentElement.classList.toggle('dark', mode === 'dark');
    document.documentElement.dataset.theme = mode;
  }

  function renderThemeSelect() {
    window.QQBotSelect($('themeSelect'), [['global', '跟随全局'], ['light', '浅色'], ['dark', '深色']], themeMode, function (value) {
      themeMode = value;
      applyPageTheme();
      renderThemeSelect();
      try {
        localStorage.setItem(THEME_KEY, value);
      } catch (err) {
        showToast('主题已切换，但浏览器未能保存本次选择', true);
      }
    }, '页面主题');
  }

  if (SDK) SDK.onTheme(applyPageTheme);
  applyPageTheme();
  renderThemeSelect();

  function boot() {
    load(true).then(function () {
      var page = savedPage();
      if (page && page !== 'bots') doSwitchPage(page);
    });
  }

  if (SDK && SDK.ready) SDK.ready.then(boot, boot);
  else boot();
})();
