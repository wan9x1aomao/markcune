// In-app updates: a centered dialog announces new versions as soon as the app opens,
// streams download progress, and restarts cleanly after saving.
//
// The shell kicks off a mirror-first background check on startup (before the first window finishes
// booting) and emits `update-available` as soon as it answers; `recheck()` can also be called
// freely on launch, on focus, and on a timer without causing duplicate prompts.
import { getVersion } from '@tauri-apps/api/app';

const UPDATE_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="M6.5 10.5 12 5l5.5 5.5"/><path d="M5 19h14"/></svg>`;

/** Splits release notes from `latest.json` into a clean lead summary and bullet list. */
export function parseReleaseNotes(raw) {
  if (!raw || typeof raw !== 'string') return { summary: '', items: [] };
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return { summary: '', items: [] };

  let summary = '';
  const items = [];
  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i];
    if (i === 0) {
      // `latest.json` notes conventionally start with the version ("4.2.0：…"); the modal header
      // already names the version, so strip the duplicate prefix.
      line = line.replace(/^v?\d+\.\d+\.\d+\s*[：:]\s*/, '').trim();
      if (!line) continue;
    }
    const bullet = line.match(/^[-*•]\s+(.*)$/);
    if (bullet) {
      const text = bullet[1].trim();
      if (text) items.push(text);
    } else if (!summary) {
      summary = line;
    } else {
      items.push(line);
    }
  }
  return { summary, items };
}

/** Options: api, toast, beforeRestart() (saves the document), onClose() (restores focus). */
export function createUpdater(el, { api, toast, beforeRestart, onClose } = {}) {
  if (el) el.hidden = true;

  let overlay = null;
  let titleEl = null;
  let versionEl = null;
  let closeBtn = null;
  let bodyEl = null;
  let actionsEl = null;
  let progressBarEl = null;
  let progressFillEl = null;
  let progressTextEl = null;

  let state = 'idle'; // 'idle' | 'available' | 'downloading' | 'ready' | 'restarting' | 'error'
  let currentInfo = null;
  let dismissedVersion = null;

  const isDismissible = () => state !== 'downloading' && state !== 'restarting';

  function onKeyDown(event) {
    if (event.key !== 'Escape' || !overlay || !isDismissible()) return;
    event.preventDefault();
    event.stopPropagation();
    dismiss();
  }

  function closeModal({ restoreFocus = true } = {}) {
    if (!overlay) return;
    document.removeEventListener('keydown', onKeyDown, true);
    overlay.remove();
    overlay = null;
    titleEl = null;
    versionEl = null;
    closeBtn = null;
    bodyEl = null;
    actionsEl = null;
    progressBarEl = null;
    progressFillEl = null;
    progressTextEl = null;
    state = 'idle';
    if (restoreFocus) onClose?.();
  }

  function dismiss() {
    if (!isDismissible()) return;
    if (currentInfo?.version) dismissedVersion = currentInfo.version;
    closeModal();
  }

  function ensureModal() {
    if (overlay) return;
    overlay = document.createElement('div');
    overlay.className = 'overlay update-overlay';
    overlay.setAttribute('role', 'presentation');
    overlay.innerHTML = `
      <div class="update-modal" role="dialog" aria-modal="true" aria-labelledby="update-modal-title">
        <div class="update-modal-head">
          <div class="update-modal-icon" aria-hidden="true">${UPDATE_ICON}</div>
          <div class="update-modal-heading">
            <h2 id="update-modal-title" class="update-modal-title"></h2>
            <div class="update-modal-version"></div>
          </div>
          <button type="button" class="icon-button update-modal-close" title="关闭" aria-label="关闭">×</button>
        </div>
        <div class="update-modal-body"></div>
        <div class="update-modal-actions"></div>
      </div>
    `;
    titleEl = overlay.querySelector('.update-modal-title');
    versionEl = overlay.querySelector('.update-modal-version');
    closeBtn = overlay.querySelector('.update-modal-close');
    bodyEl = overlay.querySelector('.update-modal-body');
    actionsEl = overlay.querySelector('.update-modal-actions');

    closeBtn.addEventListener('click', dismiss);
    overlay.addEventListener('mousedown', (event) => {
      if (event.target === overlay && isDismissible()) dismiss();
    });
    document.addEventListener('keydown', onKeyDown, true);
    document.body.appendChild(overlay);
  }

  function renderVersion(info) {
    if (!versionEl) return;
    versionEl.replaceChildren();
    if (!info?.version) {
      versionEl.hidden = true;
      return;
    }
    versionEl.hidden = false;
    if (info.currentVersion && info.currentVersion !== info.version) {
      const cur = document.createElement('span');
      cur.className = 'update-ver-current';
      cur.textContent = `v${info.currentVersion}`;
      const arrow = document.createElement('span');
      arrow.className = 'update-ver-arrow';
      arrow.textContent = '→';
      const next = document.createElement('span');
      next.className = 'update-ver-next';
      next.textContent = `v${info.version}`;
      versionEl.append(cur, arrow, next);
    } else {
      const next = document.createElement('span');
      next.className = 'update-ver-next';
      next.textContent = `MarkCune v${info.version}`;
      versionEl.append(next);
    }
  }

  function setActions(actions) {
    if (!actionsEl) return;
    actionsEl.replaceChildren();
    actionsEl.hidden = !actions.length;
    for (const [label, run, primary] of actions) {
      const button = Object.assign(document.createElement('button'), {
        type: 'button',
        className: primary ? 'text-button primary' : 'text-button',
        textContent: label,
      });
      button.addEventListener('click', run);
      actionsEl.appendChild(button);
    }
  }

  function renderAvailable(info) {
    state = 'available';
    currentInfo = info;
    ensureModal();
    titleEl.textContent = '发现新版本';
    renderVersion(info);
    closeBtn.hidden = false;

    const { summary, items } = parseReleaseNotes(info.notes);
    bodyEl.replaceChildren();
    const notesBox = document.createElement('div');
    notesBox.className = 'update-modal-notes';

    const lead = document.createElement('p');
    lead.className = 'update-modal-summary';
    lead.textContent = summary || '包含功能改进与问题修复，建议立即升级体验最新版本。';
    notesBox.appendChild(lead);

    if (items.length) {
      const list = document.createElement('ul');
      list.className = 'update-modal-list';
      for (const item of items) {
        const li = document.createElement('li');
        li.textContent = item;
        list.appendChild(li);
      }
      notesBox.appendChild(list);
    }
    bodyEl.appendChild(notesBox);

    setActions([
      ['稍后再说', dismiss, false],
      ['立即更新', download, true],
    ]);
    actionsEl.querySelector('.primary')?.focus();
  }

  function renderDownloading() {
    state = 'downloading';
    ensureModal();
    titleEl.textContent = '正在下载更新';
    renderVersion(currentInfo);
    closeBtn.hidden = true;

    bodyEl.replaceChildren();
    const box = document.createElement('div');
    box.className = 'update-modal-progress';
    const track = document.createElement('div');
    track.className = 'update-progress-track is-indeterminate';
    const fill = document.createElement('div');
    fill.className = 'update-progress-fill';
    track.appendChild(fill);
    const caption = document.createElement('div');
    caption.className = 'update-progress-text';
    caption.textContent = '正在连接下载服务器…';
    box.append(track, caption);
    bodyEl.appendChild(box);

    progressBarEl = track;
    progressFillEl = fill;
    progressTextEl = caption;
    setActions([]);
  }

  function renderReady(version) {
    state = 'ready';
    if (currentInfo) currentInfo = { ...currentInfo, version };
    ensureModal();
    titleEl.textContent = '更新已就绪';
    renderVersion(currentInfo ?? { version });
    closeBtn.hidden = false;

    bodyEl.replaceChildren();
    const msg = document.createElement('p');
    msg.className = 'update-modal-summary';
    msg.textContent = `MarkCune v${version} 已下载并校验完成，重新启动后即可使用新版本。`;
    bodyEl.appendChild(msg);

    setActions([
      ['稍后重启', dismiss, false],
      ['立即重启', restart, true],
    ]);
    actionsEl.querySelector('.primary')?.focus();
  }

  function renderRestarting() {
    state = 'restarting';
    ensureModal();
    titleEl.textContent = '正在保存并重新启动…';
    renderVersion(currentInfo);
    closeBtn.hidden = true;

    bodyEl.replaceChildren();
    const msg = document.createElement('p');
    msg.className = 'update-modal-summary';
    msg.textContent = '正在保存当前文档并安装新版本，请稍候。';
    bodyEl.appendChild(msg);
    setActions([]);
  }

  function renderError(errorText) {
    state = 'error';
    ensureModal();
    titleEl.textContent = '更新未能完成';
    renderVersion(currentInfo);
    closeBtn.hidden = false;

    bodyEl.replaceChildren();
    const err = document.createElement('div');
    err.className = 'update-modal-error';
    err.textContent = errorText || '下载更新失败，请检查网络连接后重试。';
    bodyEl.appendChild(err);

    setActions([
      ['关闭', dismiss, false],
      ['重试', () => check(false), true],
    ]);
  }

  function present(info, automatic) {
    if (!info?.version) return;
    if (automatic && dismissedVersion === info.version) return;
    if (state === 'downloading' || state === 'restarting') return;
    if (overlay && currentInfo?.version === info.version && (state === 'available' || state === 'ready')) return;
    renderAvailable(info);
  }

  async function check(automatic) {
    if (!automatic) dismissedVersion = null;
    let info;
    try {
      info = await api.checkUpdate(automatic);
    } catch (error) {
      if (automatic) {
        // Not worth interrupting the writing for; 设置 › 关于 has the reason, and the shell will
        // try again in ten minutes.
        console.warn('check for updates failed:', error);
      } else {
        toast(String(error), 4000);
      }
      return;
    }
    if (!info) {
      if (!automatic) toast(`已是最新版本（${await getVersion()}）`);
      return;
    }
    present(info, automatic);
  }

  async function download() {
    if (state === 'downloading' || state === 'restarting') return;
    renderDownloading();
    try {
      const version = await api.downloadUpdate();
      renderReady(version);
    } catch (error) {
      renderError(String(error));
    }
  }

  async function restart() {
    if (state === 'restarting') return;
    renderRestarting();
    await beforeRestart();
    api.restartToUpdate();
  }

  api.on('update-available', (info) => {
    present(info, true);
  });

  api.on('update-progress', ({ downloaded, total }) => {
    if (state !== 'downloading' || !progressTextEl || !progressBarEl || !progressFillEl) return;
    const size = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    if (total && total > 0) {
      const pct = Math.max(0, Math.min(100, Math.floor((downloaded / total) * 100)));
      progressBarEl.classList.remove('is-indeterminate');
      progressFillEl.style.width = `${pct}%`;
      progressTextEl.textContent = `已下载 ${pct}%（${size(downloaded)} / ${size(total)}）`;
    } else {
      progressBarEl.classList.add('is-indeterminate');
      progressTextEl.textContent = `正在下载更新… ${size(downloaded)}`;
    }
  });

  return {
    check,
    /** A check nobody asked for: quiet on screen, instant on cold start and mirror-backed. */
    recheck: () => check(true),
    status: () => api.updateStatus(),
  };
}
