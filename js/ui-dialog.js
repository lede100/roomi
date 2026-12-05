// 统一应用内定制弹窗（替代系统原生 confirm / prompt，适配 4 套主题与硬件返回键）
let activeResolver = null;
let keyListenerBound = false;

function getEls() {
  return {
    backdrop: document.getElementById('appDialogBackdrop'),
    titleEl: document.getElementById('appDialogTitle'),
    msgEl: document.getElementById('appDialogMsg'),
    inputEl: document.getElementById('appDialogInput'),
    cancelBtn: document.getElementById('appDialogCancelBtn'),
    confirmBtn: document.getElementById('appDialogConfirmBtn')
  };
}

function settle(result) {
  const { backdrop } = getEls();
  if (backdrop) backdrop.classList.remove('show');
  const resolve = activeResolver;
  activeResolver = null;
  if (resolve) resolve(result);
}

export function closeActiveDialog() {
  const { backdrop } = getEls();
  if (!backdrop || !backdrop.classList.contains('show')) return false;
  settle(backdrop.dataset.mode === 'prompt' ? null : false);
  return true;
}

function openDialog(mode, {
  title = '',
  message = '',
  defaultValue = '',
  placeholder = '',
  inputType = 'text',
  confirmText = '确定',
  cancelText = '取消',
  danger = false
} = {}) {
  const { backdrop, titleEl, msgEl, inputEl, cancelBtn, confirmBtn } = getEls();
  if (!backdrop || !msgEl || !cancelBtn || !confirmBtn) {
    return Promise.resolve(mode === 'prompt' ? null : false);
  }
  if (activeResolver) {
    settle(backdrop.dataset.mode === 'prompt' ? null : false);
  }

  backdrop.dataset.mode = mode;
  if (titleEl) {
    titleEl.textContent = String(title || '').trim();
    titleEl.style.display = title ? 'block' : 'none';
  }
  msgEl.textContent = String(message || '');
  msgEl.style.display = message ? 'block' : 'none';

  if (inputEl) {
    if (mode === 'prompt') {
      inputEl.type = inputType === 'password' ? 'password' : 'text';
      inputEl.value = String(defaultValue ?? '');
      inputEl.placeholder = String(placeholder || '');
      inputEl.style.display = 'block';
    } else {
      inputEl.value = '';
      inputEl.style.display = 'none';
    }
  }

  cancelBtn.textContent = cancelText || '取消';
  confirmBtn.textContent = confirmText || '确定';
  confirmBtn.classList.toggle('danger', Boolean(danger));

  return new Promise(resolve => {
    activeResolver = resolve;

    const finishCancel = () => settle(mode === 'prompt' ? null : false);
    const finishConfirm = () => {
      if (mode === 'prompt') {
        settle(inputEl ? inputEl.value : '');
      } else {
        settle(true);
      }
    };

    cancelBtn.onclick = finishCancel;
    confirmBtn.onclick = finishConfirm;
    backdrop.onclick = e => {
      if (e.target === backdrop) finishCancel();
    };
    if (inputEl) {
      inputEl.onkeydown = e => {
        if (e.key === 'Enter' && mode === 'prompt') {
          e.preventDefault();
          finishConfirm();
        }
      };
    }
    if (!keyListenerBound) {
      keyListenerBound = true;
      window.addEventListener('keydown', e => {
        if (e.key === 'Escape') closeActiveDialog();
      });
    }

    backdrop.classList.add('show');
    if (mode === 'prompt' && inputEl) {
      requestAnimationFrame(() => {
        try {
          inputEl.focus({ preventScroll: true });
          if (inputType !== 'password') inputEl.select?.();
        } catch {}
      });
    }
  });
}

export function showConfirm(optsOrMessage = {}) {
  const opts = typeof optsOrMessage === 'string' ? { message: optsOrMessage } : (optsOrMessage || {});
  return openDialog('confirm', {
    title: opts.title || '请确认',
    message: opts.message || '',
    confirmText: opts.confirmText || '确定',
    cancelText: opts.cancelText || '取消',
    danger: Boolean(opts.danger)
  });
}

export function showPrompt(optsOrMessage = {}) {
  const opts = typeof optsOrMessage === 'string' ? { message: optsOrMessage } : (optsOrMessage || {});
  return openDialog('prompt', {
    title: opts.title || '',
    message: opts.message || '',
    defaultValue: opts.defaultValue ?? '',
    placeholder: opts.placeholder || '',
    inputType: opts.inputType || 'text',
    confirmText: opts.confirmText || '确定',
    cancelText: opts.cancelText || '取消',
    danger: Boolean(opts.danger)
  });
}
