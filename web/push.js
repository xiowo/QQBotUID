(function () {
  'use strict';

  var DEFAULT_RECENT_DAYS = 7;
  var DAYS_MIN = 1;
  var DAYS_MAX = 366;
  var DAYS_KEY = 'qqbotuid.push.recentDays';
  var PREVIEW_KEY = 'qqbotuid.push.preview';
  var OPENID_RE = /^[0-9A-Fa-f]{32}$/;
  var OPENID_TIP = '格式不正确，应为 32 位英文或数字';
  var MAX_TEST_TARGETS = 50;
  var PUSH_IMAGE_MARKER = '/push_images/';

  function loadPreview() {
    try {
      return localStorage.getItem(PREVIEW_KEY) === '1';
    } catch (err) {
      return false;
    }
  }

  function loadDays() {
    var result = { direct: DEFAULT_RECENT_DAYS, group: DEFAULT_RECENT_DAYS };
    try {
      var raw = JSON.parse(localStorage.getItem(DAYS_KEY) || '{}');
      ['direct', 'group'].forEach(function (kind) {
        var value = parseInt(raw && raw[kind], 10);
        if (Number.isFinite(value) && value >= DAYS_MIN && value <= DAYS_MAX) result[kind] = value;
      });
    } catch (err) {
      // 读不到本地设置时用默认天数
    }
    return result;
  }

  window.QQBotPush = function (ui) {
    var $ = function (id) { return document.getElementById(id); };
    var esc = function (value) {
      return String(value === null || value === undefined ? '' : value).replace(/[&<>"']/g, function (ch) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
      });
    };
    var state = {
      bots: [],
      appid: '',
      tab: 'direct',
      users: [],
      importName: '',
      importInvalid: 0,
      groups: [],
      groupLoadedFor: '',
      groupLoading: false,
      groupError: '',
      groupSerial: 0,
      scope: { direct: 'all', group: 'all' },
      days: loadDays(),
      preview: loadPreview(),
      recent: {
        direct: { loadedFor: '', loading: false, error: '', targets: [], intervalMs: 0, serial: 0 },
        group: { loadedFor: '', loading: false, error: '', targets: [], intervalMs: 0, serial: 0 },
      },
      settings: { appid: '', test_users: [], test_groups: [] },
      settingsDraft: { test_users: [], test_groups: [] },
      settingsDirty: false,
      settingsBusy: false,
      settingsLoading: false,
      settingsLoadedFor: '',
      settingsSerial: 0,
      extra: { appid: '', loading: false, buttons: [], suggest_prompts: [], content: '' },
      extraSerial: 0,
      extraDraft: { buttons: [], suggest_prompts: ['', '', ''] },
      extraActive: null,
      extraDirty: false,
      contentRestoredFor: '',
      extraBusy: false,
      testBusy: false,
      imageUploading: false,
      imagePreviews: {},
      imagePreviewTried: {},
      jobs: { direct: null, group: null },
      pollTimer: null,
      pollJobId: '',
    };

    function renderBotSelect() {
      var root = $('pushBot');
      if (!root || !window.QQBotSelect) return;
      var choices = state.bots.filter(function (bot) { return bot.secret_set; }).map(function (bot) {
        return [bot.appid, (bot.bot_name || bot.appid) + '（' + bot.appid + '）'];
      });
      if (!choices.some(function (choice) { return choice[0] === state.appid; })) {
        state.appid = choices.length ? choices[0][0] : '';
      }
      if (!choices.length) choices = [['', '没有可用的机器人']];
      window.QQBotSelect(root, choices, state.appid, function (value) {
        if (!value || value === state.appid) return;
        state.appid = value;
        renderBotSelect();
        resetForBot();
      }, '推送机器人', !state.bots.some(function (bot) { return bot.secret_set; }));
    }

    function resetForBot() {
      state.groups = [];
      state.groupLoadedFor = '';
      state.groupError = '';
      state.groupSerial += 1;
      state.groupLoading = false;
      resetRecent('direct');
      resetRecent('group');
      resetSettingsState();
      state.extraSerial += 1;
      state.extra = { appid: '', loading: false, buttons: [], suggest_prompts: [], content: '' };
      state.extraDraft = { buttons: [], suggest_prompts: ['', '', ''] };
      state.extraActive = null;
      state.extraDirty = false;
      state.contentRestoredFor = '';
      state.extraBusy = false;
      state.users = [];
      state.importName = '';
      state.importInvalid = 0;
      state.imagePreviews = {};
      state.imagePreviewTried = {};
      $('pushContent').value = '';
      renderImportState();
      renderExtraRows();
      syncExtraInputs();
      renderScopeState();
      renderPreview();
      clearTestResult();
      loadJobs();
      updateButtons();
      if (state.appid) {
        loadGroups(true);
        loadSettings();
        loadExtra();
        if (state.scope.direct === 'recent') loadRecent('direct', true);
        if (state.scope.group === 'recent') loadRecent('group', true);
      }
    }

    function setBots(bots) {
      var previous = state.appid;
      state.bots = Array.isArray(bots) ? bots : [];
      renderBotSelect();
      if (state.appid !== previous) resetForBot();
      updateButtons();
    }

    function setTab(tab) {
      if (tab !== 'direct' && tab !== 'group') return;
      state.tab = tab;
      var direct = tab === 'direct';
      $('pushTabDirect').classList.toggle('active', direct);
      $('pushTabDirect').setAttribute('aria-selected', String(direct));
      $('pushTabGroup').classList.toggle('active', !direct);
      $('pushTabGroup').setAttribute('aria-selected', String(!direct));
      $('pushDirectPane').hidden = !direct;
      $('pushGroupPane').hidden = direct;
      if (state.appid) {
        if (!direct) loadGroups(false);
        if (state.scope[tab] === 'recent') loadRecent(tab, false);
      }
      $('pushSuggestSection').hidden = !direct;
      clearTestResult();
      renderJob();
      syncPolling();
    }

    function setScope(kind, scope) {
      if (scope !== 'all' && scope !== 'recent') return;
      if (state.scope[kind] === scope) return;
      state.scope[kind] = scope;
      renderScopeState();
      clearTestResult();
      updateButtons();
      if (scope === 'recent') loadRecent(kind, false);
    }

    function recentDays(kind) {
      var value = state.days[kind];
      return Number.isFinite(value) && value >= DAYS_MIN && value <= DAYS_MAX ? value : DEFAULT_RECENT_DAYS;
    }

    function saveDays() {
      try {
        localStorage.setItem(DAYS_KEY, JSON.stringify(state.days));
      } catch (err) {
        // 浏览器不支持本地存储时只在本次会话生效
      }
    }

    function syncDaysInput(kind) {
      var input = $(kind === 'direct' ? 'pushDirectDays' : 'pushGroupDays');
      if (input && document.activeElement !== input) input.value = String(recentDays(kind));
    }

    function setRecentDays(kind) {
      var input = $(kind === 'direct' ? 'pushDirectDays' : 'pushGroupDays');
      var value = parseInt(input.value, 10);
      if (!Number.isFinite(value) || value < DAYS_MIN || value > DAYS_MAX) {
        input.value = String(recentDays(kind));
        ui.toast('统计天数需在 ' + DAYS_MIN + '–' + DAYS_MAX + ' 天之间', true);
        return;
      }
      if (value === state.days[kind]) return;
      state.days[kind] = value;
      saveDays();
      resetRecent(kind);
      renderScopeState();
      clearTestResult();
      updateButtons();
      if (state.scope[kind] === 'recent') loadRecent(kind, true);
    }

    function renderScopeState() {
      var directRecent = state.scope.direct === 'recent';
      $('pushDirectScopeAll').classList.toggle('active', !directRecent);
      $('pushDirectScopeAll').setAttribute('aria-checked', String(!directRecent));
      $('pushDirectScopeRecent').classList.toggle('active', directRecent);
      $('pushDirectScopeRecent').setAttribute('aria-checked', String(directRecent));
      $('pushDirectRecentBox').hidden = !directRecent;
      $('pushDirectDaysField').hidden = !directRecent;
      syncDaysInput('direct');
      $('pushDirectScopeHint').textContent = directRecent
        ? '数据看板近 ' + recentDays('direct') + ' 天活跃用户' + (state.users.length ? '，仅 CSV 内' : '') + '。'
        : '向导入的 CSV 列表逐个发送。';

      var groupRecent = state.scope.group === 'recent';
      $('pushGroupScopeAll').classList.toggle('active', !groupRecent);
      $('pushGroupScopeAll').setAttribute('aria-checked', String(!groupRecent));
      $('pushGroupScopeRecent').classList.toggle('active', groupRecent);
      $('pushGroupScopeRecent').setAttribute('aria-checked', String(groupRecent));
      $('pushGroupAllBox').hidden = groupRecent;
      $('pushGroupRecentBox').hidden = !groupRecent;
      $('pushGroupDaysField').hidden = !groupRecent;
      syncDaysInput('group');
      $('pushGroupScopeHint').textContent = groupRecent
        ? '数据看板近 ' + recentDays('group') + ' 天活跃、已开启主动消息的群。'
        : '所有已开启主动消息的群。';

      renderGroupState();
      renderRecentState('direct');
      renderRecentState('group');
    }

    function parseCsv(text) {
      var lines = String(text || '').replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
      var seen = new Set();
      var users = [];
      var invalid = 0;
      lines.forEach(function (line) {
        line = line.trim();
        if (!line) return;
        var first = line.indexOf(',') >= 0 ? line.split(',')[0] : line;
        first = first.trim().replace(/^"|"$/g, '').trim();
        if (!first) return;
        if (!users.length && /^openid$/i.test(first)) return;
        if (!OPENID_RE.test(first)) {
          invalid += 1;
          return;
        }
        if (seen.has(first)) return;
        seen.add(first);
        users.push(first);
      });
      return { users: users, invalid: invalid };
    }

    function readFileText(file) {
      if (file.text) return file.text();
      return new Promise(function (resolve, reject) {
        var reader = new FileReader();
        reader.onload = function () { resolve(String(reader.result || '')); };
        reader.onerror = function () { reject(reader.error || new Error('读取文件失败')); };
        reader.readAsText(file);
      });
    }

    async function importFile(file) {
      if (!file) return;
      if (!/\.csv$/i.test(file.name) && file.type !== 'text/csv' && file.type !== 'application/vnd.ms-excel') {
        ui.toast('请选择 CSV 文件', true);
        return;
      }
      try {
        var result = parseCsv(await readFileText(file));
        if (!result.users.length) {
          ui.toast('文件里没有找到 openid', true);
          return;
        }
        state.users = result.users;
        state.importName = file.name;
        state.importInvalid = result.invalid;
        renderImportState();
        renderScopeState();
        clearTestResult();
        ui.toast('已导入 ' + result.users.length + ' 个用户');
      } catch (error) {
        ui.toast('读取文件失败：' + (error.message || '未知错误'), true);
      }
    }

    function renderImportState() {
      var status = $('pushImportStatus');
      var clear = $('pushClearUsers');
      if (!state.users.length) {
        status.textContent = '尚未导入开放平台导出的 CSV 文件。';
        clear.hidden = true;
      } else {
        status.textContent = state.importName + '：' + state.users.length + ' 个用户'
          + (state.importInvalid ? '（跳过 ' + state.importInvalid + ' 行无效数据）' : '') + '。';
        clear.hidden = false;
      }
      updateButtons();
    }

    function groupLabel(group) {
      return (group.group_name || '未命名群') + '（' + group.group_openid + '）';
    }

    function renderGroupState() {
      var status = $('pushGroupAllStatus');
      if (!status) return;
      status.className = 'push-status';
      if (!state.appid) {
        status.textContent = '请先选择推送机器人。';
        return;
      }
      if (state.groupLoading) {
        status.textContent = '正在读取群列表…';
        return;
      }
      if (state.groupError) {
        status.textContent = '读取群列表失败：' + state.groupError;
        status.className = 'push-status error';
        return;
      }
      if (state.groupLoadedFor !== state.appid) {
        status.textContent = '尚未读取群列表。';
        return;
      }
      if (!state.groups.length) {
        status.textContent = '暂无已开启主动消息的群。';
        return;
      }
      status.textContent = '共 ' + state.groups.length + ' 个群。';
    }

    function resetRecent(kind) {
      var recent = state.recent[kind];
      recent.serial += 1;
      recent.loadedFor = '';
      recent.loading = false;
      recent.error = '';
      recent.targets = [];
      recent.intervalMs = 0;
      renderRecentState(kind);
    }

    async function loadRecent(kind, force) {
      var appid = state.appid;
      var recent = state.recent[kind];
      var key = appid + '|' + recentDays(kind);
      if (!appid) {
        resetRecent(kind);
        updateButtons();
        return;
      }
      if (!force && recent.loadedFor === key) return;
      if (recent.loading) return;
      var serial = ++recent.serial;
      recent.loading = true;
      recent.error = '';
      renderRecentState(kind);
      updateButtons();
      try {
        var data = await ui.api('/push/recent?appid=' + encodeURIComponent(appid)
          + '&target_type=' + encodeURIComponent(kind) + '&days=' + recentDays(kind));
        if (serial !== recent.serial) return;
        recent.targets = (data && data.targets) || [];
        recent.intervalMs = Number(data && data.interval_ms) || 0;
        recent.loadedFor = key;
      } catch (error) {
        if (serial !== recent.serial) return;
        recent.targets = [];
        recent.loadedFor = '';
        recent.error = error.message || '请求失败';
        ui.toast('读取最近使用数据失败：' + recent.error, true);
      } finally {
        if (serial === recent.serial) {
          recent.loading = false;
          renderRecentState(kind);
          updateButtons();
        }
      }
    }

    function recentDirectIds() {
      var ids = state.recent.direct.targets.map(function (item) { return item.target_id; });
      if (!state.users.length) return ids;
      var allowed = new Set(state.users);
      return ids.filter(function (id) { return allowed.has(id); });
    }

    function formatEstimate(count, intervalMs) {
      if (!count || !intervalMs) return '';
      var seconds = count * intervalMs / 1000;
      var text;
      if (seconds < 60) {
        text = Math.max(1, Math.round(seconds)) + ' 秒';
      } else if (seconds < 3600) {
        var mins = Math.round(seconds / 60);
        text = mins >= 60 ? '1 小时' : mins + ' 分钟';
      } else {
        var hours = Math.floor(seconds / 3600);
        var minutes = Math.round((seconds % 3600) / 60);
        if (minutes >= 60) {
          hours += 1;
          minutes = 0;
        }
        text = minutes ? hours + ' 小时 ' + minutes + ' 分钟' : hours + ' 小时';
      }
      return '（预计约 ' + text + '）';
    }

    function renderRecentState(kind) {
      var status = $(kind === 'direct' ? 'pushDirectRecentStatus' : 'pushGroupRecentStatus');
      if (!status) return;
      var recent = state.recent[kind];
      var days = recentDays(kind);
      var unit = kind === 'direct' ? '用户' : '群';
      status.className = 'push-status';
      if (!state.appid) {
        status.textContent = '请先选择推送机器人。';
        return;
      }
      if (recent.loading) {
        status.textContent = '正在读取最近使用' + unit + '…';
        return;
      }
      if (recent.error) {
        status.textContent = '读取最近使用' + unit + '失败：' + recent.error;
        status.className = 'push-status error';
        return;
      }
      if (recent.loadedFor !== state.appid + '|' + days) {
        status.textContent = '尚未读取最近使用' + unit + '。';
        return;
      }
      if (!recent.targets.length) {
        status.textContent = '近 ' + days + ' 天没有活跃' + unit + '。';
        return;
      }
      if (kind === 'direct') {
        var total = recent.targets.length;
        if (state.users.length) {
          var matched = recentDirectIds().length;
          status.textContent = '近 ' + days + ' 天活跃 ' + total + ' 个，CSV 命中 ' + matched + ' 个。'
            + formatEstimate(matched, recent.intervalMs);
        } else {
          status.textContent = '近 ' + days + ' 天活跃 ' + total + ' 个。'
            + formatEstimate(total, recent.intervalMs);
        }
      } else {
        status.textContent = '近 ' + days + ' 天活跃 ' + recent.targets.length + ' 个。'
          + formatEstimate(recent.targets.length, recent.intervalMs);
      }
    }

    async function loadGroups(force) {
      if (!state.appid) {
        state.groupSerial += 1;
        state.groupLoading = false;
        state.groups = [];
        state.groupLoadedFor = '';
        state.groupError = '';
        renderGroupState();
        updateButtons();
        return;
      }
      if (!force && state.groupLoadedFor === state.appid) return;
      if (state.groupLoading) return;
      var appid = state.appid;
      var serial = ++state.groupSerial;
      state.groupLoading = true;
      state.groupError = '';
      renderGroupState();
      updateButtons();
      try {
        var data = await ui.api('/push/groups?appid=' + encodeURIComponent(appid));
        if (serial !== state.groupSerial) return;
        state.groups = (data && data.groups) || [];
        state.groupLoadedFor = appid;
      } catch (error) {
        if (serial !== state.groupSerial) return;
        state.groups = [];
        state.groupLoadedFor = '';
        state.groupError = error.message || '请求失败';
        ui.toast('读取群列表失败：' + state.groupError, true);
      } finally {
        if (serial === state.groupSerial) {
          state.groupLoading = false;
          renderGroupState();
          updateButtons();
        }
      }
    }

    function normalizeTargetList(value) {
      if (!Array.isArray(value)) return [];
      var result = [];
      value.forEach(function (item) {
        var target = String(item || '').trim();
        if (target && result.indexOf(target) === -1) result.push(target);
      });
      return result;
    }

    function copySettingsDraft(settings) {
      return { test_users: settings.test_users.slice(), test_groups: settings.test_groups.slice() };
    }

    function sameList(a, b) {
      if (a.length !== b.length) return false;
      for (var i = 0; i < a.length; i += 1) {
        if (a[i] !== b[i]) return false;
      }
      return true;
    }

    function renderTagList(kind) {
      var host = $(kind === 'direct' ? 'pushSettingUserTags' : 'pushSettingGroupTags');
      if (!host) return;
      var list = state.settingsDraft[kind === 'direct' ? 'test_users' : 'test_groups'];
      host.innerHTML = list.map(function (id, index) {
        return '<span class="tag-chip" title="' + esc(id) + '"><code>' + esc(id) + '</code>'
          + '<button type="button" data-tag-remove="' + index + '" aria-label="移除 ' + esc(id) + '">×</button></span>';
      }).join('');
    }

    function addSettingTarget(kind, raw) {
      var key = kind === 'direct' ? 'test_users' : 'test_groups';
      var label = kind === 'direct' ? '测试用户' : '测试群';
      var parts = String(raw || '').split(/[\s,，;；]+/).filter(function (item) { return item; });
      if (!parts.length) return false;
      for (var i = 0; i < parts.length; i += 1) {
        if (!OPENID_RE.test(parts[i])) {
          ui.toast(label + ' OpenID ' + OPENID_TIP, true);
          return false;
        }
      }
      var list = state.settingsDraft[key];
      var changed = false;
      for (var j = 0; j < parts.length; j += 1) {
        var id = parts[j];
        if (list.indexOf(id) !== -1) continue;
        if (list.length >= MAX_TEST_TARGETS) {
          ui.toast(label + ' OpenID 最多添加 ' + MAX_TEST_TARGETS + ' 个', true);
          break;
        }
        list.push(id);
        changed = true;
      }
      if (changed) {
        renderTagList(kind);
        clearTestResult();
        markSettingsDirty();
      }
      return true;
    }

    function commitSettingTargets(kind) {
      var input = $(kind === 'direct' ? 'pushSettingUser' : 'pushSettingGroup');
      if (!input) return true;
      var raw = input.value.trim();
      if (!raw) return true;
      if (!addSettingTarget(kind, raw)) return false;
      input.value = '';
      return true;
    }

    function resetSettingsState() {
      state.settings = { appid: '', test_users: [], test_groups: [] };
      state.settingsDraft = { test_users: [], test_groups: [] };
      state.settingsDirty = false;
      state.settingsBusy = false;
      state.settingsLoading = false;
      state.settingsLoadedFor = '';
      state.settingsSerial += 1;
      syncSettingInputs();
    }

    function syncSettingInputs() {
      var user = $('pushSettingUser');
      var group = $('pushSettingGroup');
      if (user) user.value = '';
      if (group) group.value = '';
      renderTagList('direct');
      renderTagList('group');
    }

    var EXTRA_ACTIONS = [[2, '指令'], [1, '回调'], [0, '链接']];
    var EXTRA_STYLES = [[1, '蓝框蓝字'], [0, '灰框黑字'], [3, '灰框红字'], [4, '蓝底白字']];
    var EXTRA_PERMISSIONS = [[2, '所有人'], [1, '仅管理员']];

    function cloneExtraRows(rows) {
      return normalizeExtraRows(rows).map(function (row) {
        return row.map(function (button) { return Object.assign({}, button); });
      });
    }

    function optionHtml(items, value) {
      return items.map(function (item) {
        return '<option value="' + item[0] + '"' + (Number(value) === Number(item[0]) ? ' selected' : '') + '>' + item[1] + '</option>';
      }).join('');
    }

    function hideSettingsModal() {
      $('pushSettingsModal').hidden = true;
      if ($('bindModal').hidden && $('manualModal').hidden && $('detailModal').hidden && $('confirmModal').hidden) {
        document.body.classList.remove('modal-open');
      }
    }

    function renderExtraStatus() {
      var dock = $('pushSaveDock');
      if (!dock) return;
      dock.hidden = !state.extraDirty && !state.extraBusy;
      $('pushSaveDockText').textContent = state.extraBusy ? '正在暂存按钮配置…' : '按钮配置有未保存的修改';
      $('pushSaveDockBtn').disabled = state.extraBusy || state.imageUploading || !state.appid;
    }

    function extraButtonKey(button) {
      var b = button || {};
      var text = String(b.text || '').trim();
      var data = String(b.data || '').trim();
      return JSON.stringify({
        text: text || data,
        data: data || text,
        pressed_text: String(b.pressed_text || '').trim(),
        action: b.action === undefined || b.action === '' ? 2 : Number(b.action),
        style: b.style === undefined || b.style === '' ? 1 : Number(b.style),
        permisson: b.permisson === undefined || b.permisson === '' ? 2 : Number(b.permisson),
        id: String(b.id || '').trim(),
        group_id: String(b.group_id || '').trim(),
        content: String(b.content || '').trim(),
        confirm_text: String(b.confirm_text || '').trim(),
        cancel_text: String(b.cancel_text || '').trim(),
        smallbtn: Boolean(b.smallbtn),
        enter: Boolean(b.enter),
        reply: Boolean(b.reply),
      });
    }

    function extraDraftDirty() {
      var savedRows = normalizeExtraRows(state.extra.buttons).map(function (row) {
        return row.map(extraButtonKey);
      });
      var draftRows = state.extraDraft.buttons.map(function (row) {
        return row.map(extraButtonKey);
      });
      if (JSON.stringify(savedRows) !== JSON.stringify(draftRows)) return true;
      var savedPrompts = normalizePrompts(state.extra.suggest_prompts).map(function (item) { return item.trim(); });
      var draftPrompts = normalizePrompts(state.extraDraft.suggest_prompts).map(function (item) { return item.trim(); });
      return JSON.stringify(savedPrompts) !== JSON.stringify(draftPrompts);
    }

    function markExtraDirty() {
      state.extraDirty = extraDraftDirty();
      renderExtraStatus();
      updateButtons();
    }

    function updateExtraCount() {
      var rows = state.extraDraft.buttons;
      var total = rows.reduce(function (sum, row) { return sum + row.length; }, 0);
      $('pushBtnCount').textContent = rows.length + ' 行 / ' + total + ' 个按钮';
    }

    function newExtraButton() {
      return {
        text: '按钮', data: '', pressed_text: '', id: '', group_id: '', content: '',
        confirm_text: '', cancel_text: '', action: 2, style: 1, permisson: 2,
        smallbtn: false, enter: false, reply: false,
      };
    }

    function extraButtonLabel(button) {
      return button.text || button.data || '按钮';
    }

    function renderExtraRowButtons(rowEl, rowIndex) {
      var host = rowEl && rowEl.querySelector('.seg-btn-row');
      if (!host) return;
      var row = state.extraDraft.buttons[rowIndex] || [];
      var active = state.extraActive;
      var html = row.map(function (button, btnIndex) {
        var on = active && active.row === rowIndex && active.btn === btnIndex;
        var link = Number(button.action) === 0 ? '<span class="seg-btn__link" aria-hidden="true">↗</span>' : '';
        return '<button type="button" class="seg-btn ' + previewTone(button.style) + (on ? ' seg-btn--active' : '') + '" data-btn="' + btnIndex + '" title="点击编辑">'
          + link + '<span>' + esc(extraButtonLabel(button)) + '</span></button>';
      }).join('');
      var full = row.length >= 10;
      html += '<button type="button" class="btn seg-btn-add" data-add-btn="1"' + (full ? ' disabled title="每行最多 10 个按钮"' : ' title="给这一行添加按钮"') + '>＋</button>';
      host.innerHTML = html;
    }

    function extraEditorHtml(button) {
      var action = button.action === undefined ? 2 : button.action;
      var style = button.style === undefined ? 1 : button.style;
      var permisson = button.permisson === undefined ? 2 : button.permisson;
      return '<div class="push-btn-fields">'
        + '<label class="field"><span>显示文字</span><input data-field="text" value="' + esc(button.text || '') + '" placeholder="如：支持沫狐" autocomplete="off" /></label>'
        + '<label class="field"><span>指令 / 回调数据</span><input data-field="data" value="' + esc(button.data || '') + '" placeholder="如：支持沫狐" autocomplete="off" /></label>'
        + '<label class="field"><span>点击后文字</span><input data-field="pressed_text" value="' + esc(button.pressed_text || '') + '" placeholder="可选" autocomplete="off" /></label>'
        + '<label class="field"><span>动作类型</span><select data-field="action">' + optionHtml(EXTRA_ACTIONS, action) + '</select></label>'
        + '<label class="field"><span>样式</span><select data-field="style">' + optionHtml(EXTRA_STYLES, style) + '</select></label>'
        + '<label class="field"><span>按钮 ID</span><input data-field="id" value="' + esc(button.id || '') + '" placeholder="留空自动编号" autocomplete="off" /></label>'
        + '</div>'
        + '<div class="push-btn-checks"><label class="decor-mini-check"><input type="checkbox" data-field="smallbtn"' + (button.smallbtn ? ' checked' : '') + ' /><i></i>小按钮</label></div>'
        + '<details class="decor-advanced"><summary>高级：权限 / 弹窗 / enter / reply</summary><div class="push-btn-fields">'
        + '<label class="field"><span>权限</span><select data-field="permisson">' + optionHtml(EXTRA_PERMISSIONS, permisson) + '</select></label>'
        + '<label class="field"><span>按钮组 ID</span><input data-field="group_id" value="' + esc(button.group_id || '') + '" placeholder="可选" autocomplete="off" /></label>'
        + '<label class="field"><span>弹窗内容</span><input data-field="content" value="' + esc(button.content || '') + '" placeholder="填写后点击先弹窗" autocomplete="off" /></label>'
        + '<label class="field"><span>确认文案</span><input data-field="confirm_text" value="' + esc(button.confirm_text || '') + '" placeholder="是" autocomplete="off" /></label>'
        + '<label class="field"><span>取消文案</span><input data-field="cancel_text" value="' + esc(button.cancel_text || '') + '" placeholder="否" autocomplete="off" /></label>'
        + '</div><div class="push-btn-checks">'
        + '<label class="decor-mini-check"><input type="checkbox" data-field="enter"' + (button.enter ? ' checked' : '') + ' /><i></i>指令自动发送</label>'
        + '<label class="decor-mini-check"><input type="checkbox" data-field="reply"' + (button.reply ? ' checked' : '') + ' /><i></i>带引用回复</label>'
        + '</div></details>'
        + '<div class="decor-actions"><button class="btn danger" type="button" data-remove-btn="1">删除按钮</button><button class="btn" type="button" data-close-editor="1">收起</button></div>';
    }

    function closeExtraEditor() {
      state.extraActive = null;
      Array.from($('pushBtnRows').children).forEach(function (rowEl) {
        var editor = rowEl.querySelector('.decor-btn-editor');
        if (editor) {
          editor.hidden = true;
          editor.innerHTML = '';
        }
        renderExtraRowButtons(rowEl, Number(rowEl.dataset.row));
      });
    }

    function openExtraEditor(rowIndex, btnIndex) {
      var rows = state.extraDraft.buttons;
      var button = rows[rowIndex] && rows[rowIndex][btnIndex];
      if (!button) return;
      if (state.extraActive) closeExtraEditor();
      var rowEl = $('pushBtnRows').querySelector('.decor-row[data-row="' + rowIndex + '"]');
      if (!rowEl) return;
      var editor = rowEl.querySelector('.decor-btn-editor');
      state.extraActive = { row: rowIndex, btn: btnIndex };
      editor.dataset.row = rowIndex;
      editor.dataset.btn = btnIndex;
      editor.innerHTML = extraEditorHtml(button);
      editor.hidden = false;
      renderExtraRowButtons(rowEl, rowIndex);
    }

    function renderExtraRows() {
      var host = $('pushBtnRows');
      var rows = state.extraDraft.buttons;
      if (!rows.length) {
        host.innerHTML = '<p class="decor-empty">还没有按钮行，点「＋ 添加一行」开始配置。</p>';
        state.extraActive = null;
      } else {
        host.innerHTML = rows.map(function (row, rowIndex) {
          return '<article class="decor-row" data-row="' + rowIndex + '">'
            + '<div class="panel-item-head decor-row-head"><div class="panel-actions">'
            + '<span class="panel-item-number">第 ' + (rowIndex + 1) + ' 行</span></div>'
            + '<div class="panel-actions">'
            + '<button class="icon-action" type="button" data-row-up="1" title="上移" aria-label="上移">↑</button>'
            + '<button class="icon-action" type="button" data-row-down="1" title="下移" aria-label="下移">↓</button>'
            + '<button class="icon-action" type="button" data-row-remove="1" title="删除这一行" aria-label="删除这一行">×</button>'
            + '</div></div>'
            + '<div class="seg-btn-row"></div>'
            + '<div class="decor-btn-editor" hidden></div></article>';
        }).join('');
        Array.from(host.children).forEach(function (rowEl, rowIndex) {
          renderExtraRowButtons(rowEl, rowIndex);
          rowEl.querySelector('[data-row-up]').disabled = rowIndex === 0;
          rowEl.querySelector('[data-row-down]').disabled = rowIndex === rows.length - 1;
        });
        var active = state.extraActive;
        state.extraActive = null;
        if (active && rows[active.row] && rows[active.row][active.btn]) openExtraEditor(active.row, active.btn);
      }
      updateExtraCount();
      renderExtraStatus();
    }

    function syncExtraInputs() {
      [1, 2, 3].forEach(function (index) {
        var input = $('pushSuggest' + index);
        if (input) input.value = state.extraDraft.suggest_prompts[index - 1] || '';
      });
    }

    async function saveExtra() {
      if (!state.appid || state.extraBusy || state.imageUploading) return;
      var appid = state.appid;
      var payload = {
        appid: appid,
        buttons: state.extraDraft.buttons,
        suggest_prompts: normalizePrompts(state.extraDraft.suggest_prompts).map(function (item) { return item.trim(); }),
        content: content(),
      };
      state.extraBusy = true;
      renderExtraStatus();
      updateButtons();
      try {
        var data = await ui.api('/push/extra', { method: 'POST', body: JSON.stringify(payload) });
        if (state.appid !== appid) return;
        applyExtra(data);
        $('pushContent').value = state.extra.content;
        state.contentRestoredFor = appid;
        renderExtraRows();
        syncExtraInputs();
        renderPreview();
        clearTestResult();
        ui.toast('已暂存');
      } catch (error) {
        ui.toast('暂存失败：' + (error.message || '请求失败'), true);
      } finally {
        state.extraBusy = false;
        renderExtraStatus();
        updateButtons();
      }
    }

    function draftButton(target) {
      var editor = target.closest('.decor-btn-editor');
      if (!editor) return null;
      var row = state.extraDraft.buttons[Number(editor.dataset.row)];
      if (!row) return null;
      return row[Number(editor.dataset.btn)] || null;
    }

    function openSettings() {
      if (!state.appid) {
        ui.toast('请先选择推送机器人', true);
        return;
      }
      state.settingsDraft = copySettingsDraft(state.settings);
      state.settingsDirty = false;
      syncSettingInputs();
      updateButtons();
      $('pushSettingsModal').hidden = false;
      document.body.classList.add('modal-open');
      $('pushSettingUser').focus();
    }

    function closeSettings() {
      var modal = $('pushSettingsModal');
      if (!modal || modal.hidden || state.settingsBusy) return;
      hideSettingsModal();
      state.settingsDraft = copySettingsDraft(state.settings);
      state.settingsDirty = false;
      syncSettingInputs();
      updateButtons();
    }

    function markSettingsDirty() {
      state.settingsDirty = !sameList(state.settingsDraft.test_users, state.settings.test_users)
        || !sameList(state.settingsDraft.test_groups, state.settings.test_groups);
      updateButtons();
    }

    async function loadSettings() {
      var appid = state.appid;
      if (!appid) return;
      var serial = ++state.settingsSerial;
      state.settingsLoading = true;
      state.settingsLoadedFor = '';
      updateButtons();
      try {
        var data = await ui.api('/push/settings?appid=' + encodeURIComponent(appid));
        if (serial !== state.settingsSerial || state.appid !== appid) return;
        state.settings = {
          appid: appid,
          test_users: normalizeTargetList(data && data.test_users),
          test_groups: normalizeTargetList(data && data.test_groups),
        };
        state.settingsDraft = copySettingsDraft(state.settings);
        state.settingsDirty = false;
        state.settingsLoadedFor = appid;
        syncSettingInputs();
      } catch (error) {
        if (serial !== state.settingsSerial || state.appid !== appid) return;
        state.settingsLoadedFor = appid;
        ui.toast('读取测试目标设置失败：' + (error.message || '请求失败'), true);
      } finally {
        if (serial === state.settingsSerial && state.appid === appid) {
          state.settingsLoading = false;
          updateButtons();
        }
      }
    }

    async function saveSettings() {
      if (!state.appid || state.settingsBusy) return;
      if (!commitSettingTargets('direct') || !commitSettingTargets('group')) return;
      var appid = state.appid;
      var payload = {
        appid: appid,
        test_users: state.settingsDraft.test_users.slice(),
        test_groups: state.settingsDraft.test_groups.slice(),
      };
      state.settingsBusy = true;
      updateButtons();
      try {
        var data = await ui.api('/push/settings', { method: 'POST', body: JSON.stringify(payload) });
        if (state.appid !== appid) return;
        state.settings = {
          appid: appid,
          test_users: normalizeTargetList(data && data.test_users),
          test_groups: normalizeTargetList(data && data.test_groups),
        };
        state.settingsDraft = copySettingsDraft(state.settings);
        state.settingsDirty = false;
        state.settingsLoadedFor = appid;
        syncSettingInputs();
        hideSettingsModal();
        clearTestResult();
        ui.toast('测试目标设置已保存');
      } catch (error) {
        ui.toast('保存测试目标设置失败：' + (error.message || '请求失败'), true);
      } finally {
        if (state.appid === appid) {
          state.settingsBusy = false;
          updateButtons();
        }
      }
    }

    function mdEmphasis(text) {
      return text
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/__([^_]+)__/g, '<strong>$1</strong>')
        .replace(/~~([^~]+)~~/g, '<del>$1</del>')
        .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
        .replace(/(^|[^_])_([^_\n]+)_/g, '$1<em>$2</em>');
    }

    function cachedImagePreview(url) {
      if (state.imagePreviews[url]) return state.imagePreviews[url];
      if (url.indexOf(PUSH_IMAGE_MARKER) === -1 || state.imagePreviewTried[url]) return '';
      state.imagePreviewTried[url] = true;
      var name = url.slice(url.lastIndexOf('/') + 1);
      ui.api('/push/image?name=' + encodeURIComponent(name)).then(function (data) {
        if (!data || !data.data_url) return;
        state.imagePreviews[url] = data.data_url;
        renderPreview();
      }).catch(function () {
      });
      return '';
    }

    function mdInline(text) {
      var tokens = [];
      function hold(html) {
        tokens.push(html);
        return '\u0000' + (tokens.length - 1) + '\u0000';
      }
      var html = esc(text);
      html = html.replace(/`([^`]+)`/g, function (_, code) { return hold('<code>' + code + '</code>'); });
      html = html.replace(/!\[([^\]]*)\]\(((?:[^()\n]|\([^()\n]*\))+)\)/g, function (_, alt, url) {
        if (/^https?:\/\//i.test(url)) return hold('<img src="' + url + '" alt="' + alt + '" loading="lazy" />');
        var local = cachedImagePreview(url);
        if (local) return hold('<img src="' + local + '" alt="' + alt + '" loading="lazy" />');
        return alt;
      });
      html = html.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, function (_, label, url) {
        if (/^(https?:|mqqapi:)/i.test(url)) {
          return hold('<a href="' + url + '" target="_blank" rel="noreferrer">' + mdEmphasis(label) + '</a>');
        }
        return label;
      });
      html = mdEmphasis(html);
      return html.replace(/\u0000(\d+)\u0000/g, function (_, idx) { return tokens[Number(idx)] || ''; });
    }

    function renderMarkdown(source) {
      var lines = String(source || '').replace(/\r\n?/g, '\n').split('\n');
      var out = [];
      var para = [];
      var quote = [];
      var listType = '';
      var listItems = [];
      var inCode = false;
      var codeLines = [];

      function flushPara() {
        if (!para.length) return;
        out.push('<p>' + para.map(mdInline).join('<br>') + '</p>');
        para = [];
      }
      function flushList() {
        if (!listType) return;
        out.push('<' + listType + '>' + listItems.join('') + '</' + listType + '>');
        listType = '';
        listItems = [];
      }
      function flushQuote() {
        if (!quote.length) return;
        out.push('<blockquote>' + quote.map(mdInline).join('<br>') + '</blockquote>');
        quote = [];
      }
      function flushAll() {
        flushPara();
        flushList();
        flushQuote();
      }

      for (var i = 0; i < lines.length; i += 1) {
        var line = lines[i];
        if (/^\s*```/.test(line)) {
          if (inCode) {
            out.push('<pre><code>' + esc(codeLines.join('\n')) + '</code></pre>');
            codeLines = [];
            inCode = false;
          } else {
            flushAll();
            inCode = true;
          }
          continue;
        }
        if (inCode) {
          codeLines.push(line);
          continue;
        }
        if (!line.trim()) {
          flushAll();
          continue;
        }
        var heading = line.match(/^(#{1,6})\s+(.*)$/);
        if (heading) {
          flushAll();
          var level = heading[1].length;
          out.push('<h' + level + '>' + mdInline(heading[2].replace(/\s+#+\s*$/, '')) + '</h' + level + '>');
          continue;
        }
        if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
          flushAll();
          out.push('<hr>');
          continue;
        }
        var quoteMatch = line.match(/^\s*>\s?(.*)$/);
        if (quoteMatch) {
          flushPara();
          flushList();
          quote.push(quoteMatch[1]);
          continue;
        }
        var ul = line.match(/^\s*[-*+]\s+(.*)$/);
        var ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
        if (ul || ol) {
          flushPara();
          flushQuote();
          var type = ul ? 'ul' : 'ol';
          if (listType !== type) {
            flushList();
            listType = type;
          }
          listItems.push('<li>' + mdInline((ul || ol)[1]) + '</li>');
          continue;
        }
        flushList();
        flushQuote();
        para.push(line);
      }
      if (inCode) out.push('<pre><code>' + esc(codeLines.join('\n')) + '</code></pre>');
      flushAll();
      return out.join('');
    }

    function normalizeExtraRows(rows) {
      if (!Array.isArray(rows)) return [];
      return rows.map(function (row) {
        return Array.isArray(row) ? row.filter(function (button) {
          return button && typeof button === 'object';
        }) : [];
      }).filter(function (row) { return row.length; });
    }

    function normalizePrompts(prompts) {
      var list = Array.isArray(prompts) ? prompts : [];
      return [0, 1, 2].map(function (index) { return String(list[index] || ''); });
    }

    function applyExtra(data) {
      var content = String((data && data.content) || '');
      state.extra = {
        appid: state.appid,
        loading: false,
        buttons: normalizeExtraRows(data && data.buttons),
        suggest_prompts: normalizePrompts(data && data.suggest_prompts),
        content: content,
      };
      state.extraDraft = {
        buttons: cloneExtraRows(state.extra.buttons),
        suggest_prompts: normalizePrompts(state.extra.suggest_prompts),
      };
      state.extraActive = null;
      state.extraDirty = false;
    }

    async function loadExtra() {
      var appid = state.appid;
      if (!appid) {
        state.extraSerial += 1;
        state.extra = { appid: '', loading: false, buttons: [], suggest_prompts: [] };
        renderPreview();
        return;
      }
      if (state.extra.loading && state.extra.appid === appid) return;
      var serial = ++state.extraSerial;
      state.extra = {
        appid: appid,
        loading: true,
        buttons: state.extra.appid === appid ? state.extra.buttons : [],
        suggest_prompts: state.extra.appid === appid ? state.extra.suggest_prompts : [],
        content: state.extra.appid === appid ? state.extra.content : '',
      };
      renderPreview();
      updateButtons();
      try {
        var data = await ui.api('/push/extra?appid=' + encodeURIComponent(appid));
        if (serial !== state.extraSerial || state.appid !== appid) return;
        applyExtra(data);
      } catch (error) {
        if (serial !== state.extraSerial || state.appid !== appid) return;
        state.extra = { appid: appid, loading: false, buttons: [], suggest_prompts: [], content: '' };
        state.extraDraft = { buttons: [], suggest_prompts: ['', '', ''] };
        state.extraDirty = false;
        ui.toast('读取推送按钮配置失败：' + (error.message || '请求失败'), true);
      }
      if (state.appid === appid && state.contentRestoredFor !== appid) {
        state.contentRestoredFor = appid;
        if (!$('pushContent').value) {
          $('pushContent').value = state.extra.content || '';
        }
      }
      renderExtraRows();
      syncExtraInputs();
      renderPreview();
      updateButtons();
    }

    function previewTone(style) {
      var value = Number(style);
      if (value === 0) return 'seg-btn--plain';
      if (value === 3) return 'seg-btn--danger';
      if (value === 4) return 'seg-btn--solid';
      return 'seg-btn--primary';
    }

    function renderPreview() {
      var toggle = $('pushPreviewToggle');
      var row = $('pushContentRow');
      var pane = $('pushPreviewPane');
      var bubble = $('pushPreviewText');
      if (!toggle || !row || !pane || !bubble) return;
      var on = Boolean(state.preview);
      toggle.checked = on;
      row.classList.toggle('preview-on', on);
      pane.hidden = !on;
      if (!on) return;
      var value = content();
      if (!value) {
        bubble.textContent = '暂无内容';
        bubble.classList.add('empty');
        return;
      }
      bubble.innerHTML = renderMarkdown(value);
      bubble.classList.remove('empty');
    }

    function setPreview(on) {
      state.preview = Boolean(on);
      try {
        localStorage.setItem(PREVIEW_KEY, state.preview ? '1' : '0');
      } catch (err) {
        // 浏览器不支持本地存储时只在本次会话生效
      }
      renderPreview();
    }

    function clearTestResult() {
      var el = $('pushTestResult');
      if (!el) return;
      el.textContent = '';
      el.className = 'push-status';
    }

    function setTestResult(text, tone) {
      var el = $('pushTestResult');
      el.textContent = text || '';
      el.className = 'push-status' + (tone ? ' ' + tone : '');
    }

    function content() {
      return $('pushContent').value.trim();
    }

    function readImageFile(file) {
      return new Promise(function (resolve, reject) {
        var reader = new FileReader();
        reader.onload = function () { resolve(String(reader.result || '')); };
        reader.onerror = function () { reject(new Error('读取图片失败')); };
        reader.readAsDataURL(file);
      });
    }

    function insertContent(text) {
      var el = $('pushContent');
      var value = el.value;
      var start = typeof el.selectionStart === 'number' ? el.selectionStart : value.length;
      var end = typeof el.selectionEnd === 'number' ? el.selectionEnd : start;
      var before = value.slice(0, start);
      var after = value.slice(end);
      var piece = text;
      if (before && !/\n$/.test(before)) piece = '\n' + piece;
      if (after && !/^\n/.test(after)) piece += '\n';
      el.value = before + piece + after;
      var caret = (before + piece).length;
      el.focus();
      el.setSelectionRange(caret, caret);
      clearTestResult();
      renderPreview();
    }

    async function uploadImages(files) {
      if (!files.length || state.imageUploading) return;
      var appid = state.appid;
      state.imageUploading = true;
      renderExtraStatus();
      updateButtons();
      var added = 0;
      var lastError = '';
      for (var i = 0; i < files.length; i += 1) {
        var file = files[i];
        if (file.type && !/^image\//.test(file.type)) {
          lastError = '仅支持上传图片文件';
          continue;
        }
        try {
          var dataUrl = await readImageFile(file);
          var data = await ui.api('/push/image', { method: 'POST', body: JSON.stringify({ data: dataUrl }) });
          if (state.appid !== appid) break;
          if (data && data.markdown) {
            state.imagePreviews[data.path] = dataUrl;
            insertContent(data.markdown);
            added += 1;
          }
        } catch (error) {
          lastError = error.message || '上传失败';
        }
      }
      state.imageUploading = false;
      renderExtraStatus();
      updateButtons();
      if (added) ui.toast(added > 1 ? '已添加 ' + added + ' 张图片' : '图片已添加');
      if (lastError) ui.toast('图片上传失败：' + lastError, true);
    }

    function testTargets(kind) {
      return (kind === 'direct' ? state.settings.test_users : state.settings.test_groups).slice();
    }

    function testTargetLabel(kind) {
      var ids = testTargets(kind);
      if (kind === 'direct') {
        if (!ids.length) return '测试用户';
        if (ids.length === 1) return '测试用户 ' + ids[0];
        return ids.length + ' 个测试用户';
      }
      if (!ids.length) return '测试群';
      if (ids.length === 1) {
        var group = state.groups.find(function (item) { return item.group_openid === ids[0]; });
        return '测试群 ' + (group ? groupLabel(group) : ids[0]);
      }
      return ids.length + ' 个测试群';
    }

    function targetsFor(kind) {
      if (kind === 'direct') {
        if (state.scope.direct === 'recent') {
          var recent = state.recent.direct;
          if (recent.loading) return { targets: [], error: '正在读取最近使用用户，请稍候' };
          if (recent.error) return { targets: [], error: '读取最近使用用户失败：' + recent.error };
          var recentIds = recentDirectIds();
          if (!recentIds.length) {
            if (state.users.length && recent.targets.length) {
              return { targets: [], error: '近 ' + recentDays('direct') + ' 天 CSV 列表里没有最近使用的用户' };
            }
            return { targets: [], error: '近 ' + recentDays('direct') + ' 天没有可推送的最近使用用户' };
          }
          return { targets: recentIds, error: '' };
        }
        if (!state.users.length) return { targets: [], error: '请先导入好友 CSV 列表' };
        return { targets: state.users.slice(), error: '' };
      }
      if (state.scope.group === 'recent') {
        var groupRecent = state.recent.group;
        if (groupRecent.loading) return { targets: [], error: '正在读取最近使用的群，请稍候' };
        if (groupRecent.error) return { targets: [], error: '读取最近使用的群失败：' + groupRecent.error };
        var groupIds = groupRecent.targets.map(function (item) { return item.target_id; });
        if (!groupIds.length) return { targets: [], error: '近 ' + recentDays('group') + ' 天没有可推送的最近使用群' };
        return { targets: groupIds, error: '' };
      }
      if (state.groupLoading) return { targets: [], error: '正在读取群列表，请稍候' };
      if (state.groupError) return { targets: [], error: '读取群列表失败：' + state.groupError };
      if (!state.groups.length) return { targets: [], error: '暂无已开启主动消息的群' };
      return { targets: state.groups.map(function (group) { return group.group_openid; }), error: '' };
    }

    function validateTest(tab) {
      var kind = tab || state.tab;
      if (!state.appid) return '请先选择推送机器人';
      if (!content()) return '请填写推送内容';
      if (state.settingsLoading || state.settingsBusy) return '正在读取或保存测试目标设置，请稍候';
      if (state.settingsDirty) return '测试目标设置有未保存的修改，请先点击「保存设置」';
      if (state.extraDirty) return '按钮或自动建议有未保存的修改，请先点击「暂存」';
      var ids = testTargets(kind);
      if (!ids.length) {
        return kind === 'direct'
          ? '请先在「测试目标设置」中添加并保存测试用户 OpenID'
          : '请先在「测试目标设置」中添加并保存测试群 OpenID';
      }
      for (var i = 0; i < ids.length; i += 1) {
        if (!OPENID_RE.test(ids[i])) {
          return (kind === 'direct' ? '测试用户 OpenID ' : '测试群 OpenID ') + OPENID_TIP;
        }
      }
      return '';
    }

    function validateFormal() {
      var base = validateTest(state.tab);
      if (base) return base;
      var picked = targetsFor(state.tab);
      if (picked.error) return picked.error;
      var job = currentJob();
      if (job && job.status === 'running') {
        return '该机器人的' + (state.tab === 'direct' ? '私聊' : '群聊') + '推送任务正在进行，请先等待完成或取消';
      }
      return '';
    }

    async function sendTest(tab) {
      var type = tab || state.tab;
      var error = validateTest(type);
      if (error) {
        ui.toast(error, true);
        return { ok: false, error: error };
      }
      var ids = testTargets(type);
      var label = testTargetLabel(type);
      state.testBusy = true;
      updateButtons();
      setTestResult('正在向' + label + '发送测试消息…', 'pending');
      try {
        var data = await ui.api('/push/test', {
          method: 'POST',
          body: JSON.stringify({
            appid: state.appid,
            target_type: type,
            target_ids: ids,
            content: content(),
          }),
        });
        if (data && data.ok) {
          setTestResult('测试消息已成功发送到' + label + '。', 'ok');
          ui.toast('测试消息已发送');
          return { ok: true, message_id: data.message_id };
        }
        var results = (data && data.results) || [];
        var failed = results.filter(function (item) { return !item.ok; });
        var reason = failed.length
          ? '成功 ' + (data.sent || 0) + '，失败 ' + (data.failed || failed.length)
            + '（' + failed[0].target_id + '：' + (failed[0].error || '发送失败') + '）'
          : ((data && data.error) || '平台拒绝发送');
        setTestResult('测试推送失败：' + reason, 'error');
        ui.toast('测试推送失败：' + reason, true);
        return { ok: false, error: reason };
      } catch (err) {
        var message = err.message || '请求失败';
        setTestResult('测试推送失败：' + message, 'error');
        ui.toast('测试推送失败：' + message, true);
        return { ok: false, error: message };
      } finally {
        state.testBusy = false;
        updateButtons();
      }
    }

    function currentJob() {
      return state.jobs[state.tab] || null;
    }

    function stopPolling() {
      if (state.pollTimer) {
        clearInterval(state.pollTimer);
        state.pollTimer = null;
      }
      state.pollJobId = '';
    }

    function syncPolling() {
      var job = currentJob();
      if (!job || job.status !== 'running' || !job.id) {
        stopPolling();
        return;
      }
      if (state.pollJobId === job.id) return;
      stopPolling();
      state.pollJobId = job.id;
      state.pollTimer = setInterval(function () { pollJob(job.id); }, 1000);
    }

    async function loadJobs() {
      stopPolling();
      state.jobs = { direct: null, group: null };
      var appid = state.appid;
      if (!appid) {
        renderJob();
        return;
      }
      try {
        var results = await Promise.all([
          ui.api('/push/job?appid=' + encodeURIComponent(appid) + '&target_type=direct'),
          ui.api('/push/job?appid=' + encodeURIComponent(appid) + '&target_type=group'),
        ]);
        if (state.appid !== appid) return;
        ['direct', 'group'].forEach(function (type, index) {
          var job = results[index] && results[index].job;
          state.jobs[type] = job || null;
        });
      } catch (error) {
        // 读取当前任务失败不影响页面其他操作
      }
      renderJob();
      syncPolling();
    }

    function jobDoneText(job) {
      if (job.status === 'done') return '推送完成：成功 ' + (job.sent || 0) + '，失败 ' + (job.failed || 0);
      if (job.status === 'stopped') return '推送已取消：成功 ' + (job.sent || 0) + '，失败 ' + (job.failed || 0);
      return '推送异常结束：成功 ' + (job.sent || 0) + '，失败 ' + (job.failed || 0);
    }

    async function pollJob(jobId) {
      if (!jobId) {
        stopPolling();
        return;
      }
      try {
        var data = await ui.api('/push/job/' + encodeURIComponent(jobId));
        if (!data) return;
        var type = data.target_type === 'group' ? 'group' : 'direct';
        var previous = state.jobs[type];
        if (previous && previous.id !== data.id) return;
        state.jobs[type] = data;
        if (state.tab === type) renderJob();
        if (data.status !== 'running') {
          if (state.pollJobId === data.id) stopPolling();
          ui.toast(jobDoneText(data), data.status === 'error');
          if (state.tab === type) syncPolling();
        }
      } catch (error) {
        if (state.pollJobId === jobId) stopPolling();
        ui.toast('读取推送进度失败：' + (error.message || '请求失败'), true);
      }
    }

    async function startJob(targetType, targets) {
      try {
        var data = await ui.api('/push/start', {
          method: 'POST',
          body: JSON.stringify({
            appid: state.appid,
            target_type: targetType,
            targets: targets,
            content: content(),
          }),
        });
        state.jobs[targetType] = data;
        if (state.tab === targetType) {
          renderJob();
          syncPolling();
        }
        ui.toast('已开始正式推送，共 ' + data.total + ' 个目标');
      } catch (error) {
        ui.toast('开始推送失败：' + (error.message || '请求失败'), true);
      }
    }

    function startFormal() {
      var error = validateFormal();
      if (error) {
        ui.toast(error, true);
        return;
      }
      var type = state.tab;
      var label = testTargetLabel(type);
      ui.confirm({
        title: '先推送测试消息',
        subtitle: '正式推送前需要先确认测试目标能正常收到消息',
        text: '将先向' + label + '推送测试消息，全部成功后还需要再次确认才会开始正式推送。',
        okText: '推送测试',
        onOk: function () {
          return sendTest(type).then(function (result) {
            if (!result.ok) return;
            setTimeout(function () { confirmFormal(type); }, 0);
          });
        },
      });
    }

    function confirmFormal(type) {
      var picked = targetsFor(type);
      if (picked.error) {
        ui.toast(picked.error, true);
        return;
      }
      var targets = picked.targets;
      var scopeText = state.scope[type] === 'recent' ? '最近使用（近 ' + recentDays(type) + ' 天）' : '全量推送';
      ui.confirm({
        title: '确认正式推送',
        subtitle: '测试消息已成功发送',
        text: '确认按「' + scopeText + '」向 ' + targets.length + ' 个' + (type === 'direct' ? '用户' : '群') + '正式推送这条消息吗？',
        hint: '正式推送会在后台按主动消息间隔逐条发送，开始后可在进度区取消剩余发送。',
        okText: '开始正式推送',
        onOk: function () { return startJob(type, targets); },
      });
    }

    function renderJob() {
      var box = $('pushJob');
      var job = currentJob();
      if (!job) {
        box.hidden = true;
        updateButtons();
        return;
      }
      box.hidden = false;
      var running = job.status === 'running';
      var stopBtn = $('pushJobStop');
      stopBtn.textContent = running ? '取消任务' : '完成';
      stopBtn.classList.toggle('danger', running);
      stopBtn.classList.toggle('primary', !running);
      var processed = (job.sent || 0) + (job.failed || 0);
      var percent = job.total ? Math.min(100, Math.round(processed / job.total * 100)) : 0;
      var statusText = running ? '进行中'
        : job.status === 'done' ? '已完成'
          : job.status === 'stopped' ? '已取消' : '异常结束';
      $('pushJobTitle').textContent = '推送进度 · ' + (job.target_type === 'direct' ? '私聊' : '群聊') + ' · ' + statusText;
      $('pushJobStats').textContent = '已处理 ' + processed + ' / ' + job.total
        + ' · 成功 ' + (job.sent || 0) + ' · 失败 ' + (job.failed || 0);
      $('pushJobBar').style.width = percent + '%';
      box.querySelector('.push-progress').setAttribute('aria-valuenow', String(percent));
      var note = '';
      if (job.status === 'running') note = '正在后台按主动消息间隔逐条发送，离开本页不会中断。';
      else if (job.status === 'done') note = '推送已完成。';
      else if (job.status === 'stopped') note = '已取消，剩余 ' + Math.max(0, job.total - processed) + ' 个目标未发送。';
      else note = '推送因异常中断。';
      $('pushJobNote').textContent = note;
      var errors = job.errors || [];
      $('pushJobErrors').innerHTML = errors.length
        ? '<p class="push-errors-title">最近失败（最多显示 ' + errors.length + ' 条）</p>'
        + errors.map(function (item) {
          return '<div class="push-error-row"><code>' + esc(item.target || '任务') + '</code><span>'
            + esc(item.error || '') + '</span></div>';
        }).join('')
        : '';
      updateButtons();
    }

    function stopJob() {
      var job = currentJob();
      if (!job || job.status !== 'running') return;
      var type = state.tab;
      ui.confirm({
        title: '取消推送任务？',
        text: '将取消剩余未发送的目标，已经发送的消息无法撤回。',
        okText: '取消任务',
        onOk: async function () {
          try {
            var data = await ui.api('/push/job/' + encodeURIComponent(job.id) + '/stop', { method: 'POST' });
            state.jobs[type] = data;
            stopPolling();
            renderJob();
            syncPolling();
            ui.toast('已取消推送');
          } catch (error) {
            ui.toast('取消失败：' + (error.message || '请求失败'), true);
          }
        },
      });
    }

    async function dismissJob() {
      var job = currentJob();
      if (!job || job.status === 'running') return;
      var type = state.tab;
      try {
        await ui.api('/push/job/' + encodeURIComponent(job.id) + '/dismiss', { method: 'POST' });
        state.jobs[type] = null;
        stopPolling();
        renderJob();
      } catch (error) {
        ui.toast('清除推送记录失败：' + (error.message || '请求失败'), true);
      }
    }

    function handleJobButton() {
      var job = currentJob();
      if (!job) return;
      if (job.status === 'running') stopJob();
      else dismissJob();
    }

    function updateButtons() {
      var job = currentJob();
      var running = Boolean(job && job.status === 'running');
      var settingsBusy = state.settingsBusy || state.settingsLoading;
      var busy = settingsBusy || state.extraBusy || state.imageUploading;
      $('pushOpenSettings').disabled = !state.appid || state.settingsLoading;
      $('pushSaveSettings').disabled = settingsBusy || !state.appid;
      $('pushCloseSettings').disabled = state.settingsBusy;
      $('pushCancelSettings').disabled = state.settingsBusy;
      $('pushSaveExtra').disabled = state.extraBusy || state.imageUploading || !state.appid;
      $('pushBtnAddRow').disabled = state.extraBusy || state.extraDraft.buttons.length >= 5;
      $('pushTestBtn').disabled = state.testBusy || busy || !state.appid;
      $('pushStartBtn').disabled = state.testBusy || busy || running || !state.appid;
      $('pushImageBtn').disabled = state.imageUploading;
      $('pushGroupRefresh').disabled = state.groupLoading || !state.appid;
      $('pushDirectRecentRefresh').disabled = state.recent.direct.loading || !state.appid;
      $('pushGroupRecentRefresh').disabled = state.recent.group.loading || !state.appid;
      $('pushClearUsers').hidden = !state.users.length;
      $('pushJobStop').hidden = !job;
    }

    async function open() {
      renderBotSelect();
      renderImportState();
      renderScopeState();
      renderPreview();
      updateButtons();
      if (state.appid) {
        loadGroups(false);
        if (state.settingsLoadedFor !== state.appid) loadSettings();
        loadExtra();
        if (state.scope.direct === 'recent') loadRecent('direct', false);
        if (state.scope.group === 'recent') loadRecent('group', false);
      }
      loadJobs();
    }

    $('pushTabDirect').addEventListener('click', function () { setTab('direct'); });
    $('pushTabGroup').addEventListener('click', function () { setTab('group'); });
    $('pushDirectScopeAll').addEventListener('click', function () { setScope('direct', 'all'); });
    $('pushDirectScopeRecent').addEventListener('click', function () { setScope('direct', 'recent'); });
    $('pushGroupScopeAll').addEventListener('click', function () { setScope('group', 'all'); });
    $('pushGroupScopeRecent').addEventListener('click', function () { setScope('group', 'recent'); });
    $('pushImportBtn').addEventListener('click', function () { $('pushCsvFile').click(); });
    $('pushCsvFile').addEventListener('change', function () {
      var file = this.files && this.files[0];
      this.value = '';
      if (file) importFile(file);
    });
    $('pushClearUsers').addEventListener('click', function () {
      state.users = [];
      state.importName = '';
      state.importInvalid = 0;
      renderImportState();
      renderScopeState();
      clearTestResult();
    });
    var importBox = $('pushImportBox');
    importBox.addEventListener('dragover', function (event) {
      event.preventDefault();
      importBox.classList.add('dragging');
    });
    importBox.addEventListener('dragleave', function (event) {
      if (!importBox.contains(event.relatedTarget)) importBox.classList.remove('dragging');
    });
    importBox.addEventListener('drop', function (event) {
      event.preventDefault();
      importBox.classList.remove('dragging');
      var file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
      if (file) importFile(file);
    });
    $('pushGroupRefresh').addEventListener('click', function () { loadGroups(true); });
    $('pushDirectRecentRefresh').addEventListener('click', function () { loadRecent('direct', true); });
    $('pushGroupRecentRefresh').addEventListener('click', function () { loadRecent('group', true); });
    $('pushDirectDays').addEventListener('change', function () { setRecentDays('direct'); });
    $('pushGroupDays').addEventListener('change', function () { setRecentDays('group'); });
    $('pushTestBtn').addEventListener('click', function () { sendTest(); });
    $('pushSaveExtra').addEventListener('click', saveExtra);
    $('pushSaveDockBtn').addEventListener('click', saveExtra);
    $('pushBtnAddRow').addEventListener('click', function () {
      if (state.extraBusy || state.extraDraft.buttons.length >= 5) return;
      state.extraDraft.buttons.push([newExtraButton()]);
      state.extraActive = { row: state.extraDraft.buttons.length - 1, btn: 0 };
      renderExtraRows();
      markExtraDirty();
    });
    $('pushBtnRows').addEventListener('click', function (event) {
      var rowEl = event.target.closest('.decor-row');
      if (!rowEl) return;
      var rowIndex = Number(rowEl.dataset.row);
      var row = state.extraDraft.buttons[rowIndex];
      if (!row) return;
      if (event.target.closest('[data-add-btn]')) {
        if (row.length >= 10) return;
        row.push(newExtraButton());
        state.extraActive = { row: rowIndex, btn: row.length - 1 };
        renderExtraRows();
        markExtraDirty();
        return;
      }
      if (event.target.closest('[data-row-up]')) {
        if (rowIndex <= 0) return;
        state.extraDraft.buttons.splice(rowIndex - 1, 0, state.extraDraft.buttons.splice(rowIndex, 1)[0]);
        state.extraActive = null;
        renderExtraRows();
        markExtraDirty();
        return;
      }
      if (event.target.closest('[data-row-down]')) {
        if (rowIndex >= state.extraDraft.buttons.length - 1) return;
        state.extraDraft.buttons.splice(rowIndex + 1, 0, state.extraDraft.buttons.splice(rowIndex, 1)[0]);
        state.extraActive = null;
        renderExtraRows();
        markExtraDirty();
        return;
      }
      if (event.target.closest('[data-row-remove]')) {
        state.extraDraft.buttons.splice(rowIndex, 1);
        state.extraActive = null;
        renderExtraRows();
        markExtraDirty();
        return;
      }
      var removeBtn = event.target.closest('[data-remove-btn]');
      if (removeBtn) {
        var editor = removeBtn.closest('.decor-btn-editor');
        if (!editor) return;
        row.splice(Number(editor.dataset.btn), 1);
        state.extraActive = null;
        renderExtraRows();
        markExtraDirty();
        return;
      }
      if (event.target.closest('[data-close-editor]')) {
        closeExtraEditor();
        return;
      }
      var previewBtn = event.target.closest('.seg-btn[data-btn]');
      if (previewBtn) {
        var btnIndex = Number(previewBtn.dataset.btn);
        var active = state.extraActive;
        if (active && active.row === rowIndex && active.btn === btnIndex) closeExtraEditor();
        else openExtraEditor(rowIndex, btnIndex);
      }
    });
    function handleExtraField(event) {
      var target = event.target;
      if (!target || !target.dataset || !target.dataset.field) return;
      var button = draftButton(target);
      if (!button) return;
      var key = target.dataset.field;
      if (key === 'smallbtn' || key === 'enter' || key === 'reply') {
        button[key] = target.checked;
      } else if (key === 'action' || key === 'style' || key === 'permisson') {
        button[key] = parseInt(target.value, 10);
      } else {
        button[key] = target.value;
      }
      var editor = target.closest('.decor-btn-editor');
      var rowEl = editor && editor.closest('.decor-row');
      if (rowEl) renderExtraRowButtons(rowEl, Number(rowEl.dataset.row));
      markExtraDirty();
    }
    $('pushBtnRows').addEventListener('input', handleExtraField);
    $('pushBtnRows').addEventListener('change', handleExtraField);
    [1, 2, 3].forEach(function (index) {
      $('pushSuggest' + index).addEventListener('input', function () {
        state.extraDraft.suggest_prompts[index - 1] = this.value;
        markExtraDirty();
      });
    });
    $('pushOpenSettings').addEventListener('click', openSettings);
    $('pushCloseSettings').addEventListener('click', closeSettings);
    $('pushCancelSettings').addEventListener('click', closeSettings);
    $('pushSettingsModal').addEventListener('click', function (event) {
      if (event.target.dataset.close) closeSettings();
    });
    $('pushSaveSettings').addEventListener('click', saveSettings);
    $('pushStartBtn').addEventListener('click', startFormal);
    $('pushJobStop').addEventListener('click', handleJobButton);
    $('pushContent').addEventListener('input', function () {
      clearTestResult();
      renderPreview();
    });
    $('pushImageBtn').addEventListener('click', function () { $('pushImageFile').click(); });
    $('pushImageFile').addEventListener('change', function () {
      var files = Array.prototype.slice.call(this.files || []);
      this.value = '';
      if (files.length) uploadImages(files);
    });
    $('pushPreviewToggle').addEventListener('change', function () {
      setPreview(this.checked);
    });
    function bindSettingTags(kind, boxId, inputId) {
      var box = $(boxId);
      var input = $(inputId);
      if (!box || !input) return;
      var key = kind === 'direct' ? 'test_users' : 'test_groups';
      box.addEventListener('click', function (event) {
        var remove = event.target.closest('[data-tag-remove]');
        if (remove) {
          var list = state.settingsDraft[key];
          var index = Number(remove.dataset.tagRemove);
          if (!Number.isInteger(index) || !list[index]) return;
          list.splice(index, 1);
          renderTagList(kind);
          clearTestResult();
          markSettingsDirty();
          input.focus();
          return;
        }
        if (event.target === box || event.target.closest('.tag-list')) input.focus();
      });
      input.addEventListener('keydown', function (event) {
        if (event.key === 'Enter') {
          event.preventDefault();
          commitSettingTargets(kind);
          return;
        }
        if (event.key === 'Backspace' && !input.value) {
          var list = state.settingsDraft[key];
          if (!list.length) return;
          list.pop();
          renderTagList(kind);
          clearTestResult();
          markSettingsDirty();
        }
      });
      input.addEventListener('paste', function (event) {
        var text = (event.clipboardData || window.clipboardData).getData('text');
        var parts = String(text || '').trim().split(/[\s,，;；]+/).filter(function (item) { return item; });
        if (parts.length > 1 && parts.every(function (item) { return OPENID_RE.test(item); })) {
          event.preventDefault();
          addSettingTarget(kind, parts.join(' '));
          input.value = '';
        }
      });
    }
    bindSettingTags('direct', 'pushSettingUserBox', 'pushSettingUser');
    bindSettingTags('group', 'pushSettingGroupBox', 'pushSettingGroup');
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && !$('pushSettingsModal').hidden) closeSettings();
    });

    return {
      open: open,
      setBots: setBots,
    };
  };
})();
