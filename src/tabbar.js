// In-app document tab bar: hidden for a single document, automatically shown for 2+ tabs.
import { icons } from './icons.js';
import { tabDisplayLabels } from './tabs-model.js';
import { formatKeys, showMenu } from './ui.js';

/**
 * Mounts the tab bar inside `#tabbar` and delegates all state changes to callbacks.
 */
export function createTabBar(
  root,
  {
    onSelect,
    onClose,
    onCloseOthers,
    onCloseRight,
    onNewTab,
    onReopenTab,
    onOpenInNewWindow,
    onReveal,
    onReorder,
    onRetrySave,
    revealLabel = '在访达中显示',
    hasClosedTabs = () => false,
  },
) {
  const strip = root.querySelector('.tabbar-strip');
  const newButton = root.querySelector('#tabbar-new');
  newButton.innerHTML = icons.plus;
  newButton.title = `新建标签页（${formatKeys('Mod+T')}）`;
  newButton.setAttribute('aria-label', '新建标签页');
  newButton.addEventListener('click', () => onNewTab?.());

  let lastTabs = [];
  let lastActiveId = null;

  // Vertical mouse wheel scrolls overflowing tabs horizontally.
  strip.addEventListener(
    'wheel',
    (event) => {
      if (strip.scrollWidth <= strip.clientWidth) return;
      if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
        event.preventDefault();
        strip.scrollLeft += event.deltaY;
      }
    },
    { passive: false },
  );

  // Pointer drag-to-reorder without HTML5 Drag API (keeps OS file-drop overlay untouched).
  let drag = null;
  strip.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || event.target.closest('.doc-tab-close')) return;
    const tabEl = event.target.closest('.doc-tab');
    if (!tabEl) return;
    const fromIndex = Number(tabEl.dataset.index);
    if (!Number.isInteger(fromIndex)) return;
    drag = {
      pointerId: event.pointerId,
      id: tabEl.dataset.tabId,
      fromIndex,
      startX: event.clientX,
      moved: false,
      el: tabEl,
    };
  });

  window.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (!drag.moved) {
      if (Math.abs(event.clientX - drag.startX) < 8) return;
      drag.moved = true;
      drag.el.classList.add('dragging');
      try {
        drag.el.setPointerCapture(event.pointerId);
      } catch {}
    }
    const items = [...strip.querySelectorAll('.doc-tab')];
    const target = items.findIndex((item) => {
      const rect = item.getBoundingClientRect();
      return event.clientX >= rect.left && event.clientX <= rect.right;
    });
    if (target >= 0 && target !== drag.fromIndex) {
      const from = drag.fromIndex;
      drag.fromIndex = target;
      onReorder?.(from, target);
    }
  });

  const endDrag = (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const wasMoved = drag.moved;
    drag.el.classList.remove('dragging');
    drag = null;
    if (wasMoved) {
      // Suppress the synthetic click that follows a pointer drag.
      const swallow = (e) => {
        e.stopPropagation();
        e.preventDefault();
      };
      strip.addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => strip.removeEventListener('click', swallow, { capture: true }), 0);
    }
  };
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', endDrag);

  strip.addEventListener('click', (event) => {
    const retryDot = event.target.closest('.doc-tab.active .doc-tab-dot.danger');
    if (retryDot) {
      event.stopPropagation();
      onRetrySave?.();
      return;
    }
    const closeBtn = event.target.closest('.doc-tab-close');
    if (closeBtn) {
      event.stopPropagation();
      const id = closeBtn.closest('.doc-tab')?.dataset.tabId;
      if (id) onClose?.(id);
      return;
    }
    const tabEl = event.target.closest('.doc-tab');
    if (tabEl?.dataset.tabId) onSelect?.(tabEl.dataset.tabId);
  });

  // Middle click closes a tab.
  strip.addEventListener('auxclick', (event) => {
    if (event.button !== 1) return;
    const tabEl = event.target.closest('.doc-tab');
    if (!tabEl?.dataset.tabId) return;
    event.preventDefault();
    onClose?.(tabEl.dataset.tabId);
  });

  strip.addEventListener('contextmenu', (event) => {
    const tabEl = event.target.closest('.doc-tab');
    if (!tabEl?.dataset.tabId) return;
    event.preventDefault();
    const id = tabEl.dataset.tabId;
    const index = lastTabs.findIndex((t) => t.id === id);
    const tab = lastTabs[index];
    if (!tab) return;
    const items = [
      { label: '关闭标签页', hint: formatKeys('Mod+W'), run: () => onClose?.(id) },
      { label: '关闭其他标签页', disabled: lastTabs.length <= 1, run: () => onCloseOthers?.(id) },
      { label: '关闭右侧标签页', disabled: index >= lastTabs.length - 1, run: () => onCloseRight?.(id) },
    ];
    if (hasClosedTabs()) {
      items.push('separator', { label: '重新打开关闭的标签页', run: () => onReopenTab?.() });
    }
    if (tab.path) {
      items.push(
        'separator',
        { label: '在新窗口中打开', run: () => onOpenInNewWindow?.(tab.path) },
        { label: revealLabel, run: () => onReveal?.(tab.path) },
      );
    }
    showMenu(items, { x: event.clientX, y: event.clientY });
  });

  strip.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key) || lastTabs.length < 2) return;
    const current = event.target.closest('.doc-tab');
    if (!current) return;
    event.preventDefault();
    const index = Number(current.dataset.index) || 0;
    const targetIndex =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? lastTabs.length - 1
          : (index + (event.key === 'ArrowRight' ? 1 : -1) + lastTabs.length) % lastTabs.length;
    const targetTab = lastTabs[targetIndex];
    if (targetTab) {
      onSelect?.(targetTab.id);
      strip.querySelector(`[data-tab-id="${targetTab.id}"]`)?.focus();
    }
  });

  function tabStatusIndicator(tab, active) {
    if (tab.status === 'error') {
      return {
        kind: 'danger',
        label: tab.statusDetail ? `保存失败：${tab.statusDetail}（点击重试）` : '保存失败（点击重试）',
      };
    }
    if (tab.status === 'conflict') {
      if (tab.conflictReason === 'missing') return { kind: 'warning', label: '文件已移动或删除' };
      if (tab.conflictReason === 'redirected' || tab.conflictReason === 'unverified') {
        return { kind: 'danger', label: '文件校验异常，已停止保存' };
      }
      return { kind: 'warning', label: '文件已在外部修改' };
    }
    if (tab.deletionGuard) return { kind: 'warning', label: '检测到大段删除，等待确认保存' };
    if (tab.status === 'saving' || tab.pending) return { kind: 'saving', label: '正在保存…' };
    if (!tab.path && (tab.hasDraftContent || tab.status === 'draft')) return { kind: 'draft', label: '未保存草稿' };
    if (active && tab.status === 'saved') return { kind: 'saved', label: '已保存' };
    return null;
  }

  function render(tabs, activeId, { focus = false } = {}) {
    lastTabs = tabs;
    const activeChanged = activeId !== lastActiveId;
    lastActiveId = activeId;
    const visible = tabs.length >= 2 && !focus;
    root.hidden = !visible;
    const density = tabs.length >= 6 ? 'dense' : tabs.length >= 4 ? 'compact' : 'normal';
    root.dataset.density = density;
    const wasOpen = document.body.classList.contains('tabs-open');
    document.body.classList.toggle('tabs-open', tabs.length >= 2);
    document.body.classList.toggle('tabs-many', tabs.length >= 4);
    if (!visible) return wasOpen !== (tabs.length >= 2);

    const labels = tabDisplayLabels(tabs);
    const fragment = document.createDocumentFragment();
    tabs.forEach((tab, index) => {
      const active = tab.id === activeId;
      const info = labels.get(tab.id) ?? { title: '未命名', dir: '', tooltip: '' };
      const indicator = tabStatusIndicator(tab, active);
      const el = document.createElement('div');
      el.className = `doc-tab${active ? ' active' : ''}`;
      el.dataset.tabId = tab.id;
      el.dataset.index = String(index);
      el.setAttribute('role', 'tab');
      el.setAttribute('aria-selected', String(active));
      el.setAttribute('tabindex', active ? '0' : '-1');
      el.title = indicator ? `${info.tooltip} · ${indicator.label}` : info.tooltip;

      if (indicator) {
        const dot = document.createElement('i');
        dot.className = `doc-tab-dot ${indicator.kind}`;
        dot.title = indicator.label;
        dot.setAttribute('aria-label', indicator.label);
        el.appendChild(dot);
      }

      const title = document.createElement('span');
      title.className = 'doc-tab-title';
      title.textContent = info.title;
      el.appendChild(title);

      if (info.dir) {
        const dir = document.createElement('span');
        dir.className = 'doc-tab-dir';
        dir.textContent = info.dir;
        el.appendChild(dir);
      }

      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'doc-tab-close';
      close.title = `关闭标签页（${formatKeys('Mod+W')}）`;
      close.setAttribute('aria-label', `关闭 ${info.title}`);
      close.innerHTML = icons.close;
      el.appendChild(close);

      fragment.appendChild(el);
    });

    strip.replaceChildren(fragment);
    if (activeChanged && activeId) {
      strip.querySelector(`[data-tab-id="${activeId}"]`)?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    }
    return wasOpen !== (tabs.length >= 2);
  }

  return { render };
}
