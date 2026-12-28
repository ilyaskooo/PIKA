import { api } from './api-client.js';
import { getLocale, renderFlagSwitch, t } from './i18n.js';
import { brandMark, esc, icon, openDownloadModal, renderDownloadButton, renderThemeToggle, toast } from './ui.js';

export function renderAuthScreen(root, state, { onAuthSuccess, onChangeMode, onChangeLang, onToggleTheme }) {
  const mode = state.authMode || 'landing';
  let cardInner = '';

  if (mode === 'landing') {
    cardInner = `
      <div class="auth-brand">
        ${brandMark()}
        <p class="auth-subtitle">${esc(t('startSubtitle'))}</p>
      </div>
      <div class="mode-list">
        <button type="button" class="mode-card primary-mode" data-auth-mode="login">
          <span class="mode-card-icon">${icon('user', 20)}</span>
          <strong>${esc(t('signInOption'))}</strong>
          <small>${esc(t('signInOptionHint'))}</small>
          <span class="arrow">${icon('arrowRight', 18)}</span>
        </button>
        <button type="button" class="mode-card" data-auth-mode="register">
          <span class="mode-card-icon">${icon('users', 20)}</span>
          <strong>${esc(t('registerOption'))}</strong>
          <small>${esc(t('registerOptionHint'))}</small>
          <span class="arrow">${icon('arrowRight', 18)}</span>
        </button>
      </div>
      <p class="auth-note">${esc(t('startFooter'))}</p>
    `;
  } else if (mode === 'login') {
    cardInner = `
      <button type="button" class="auth-back" data-auth-mode="landing">${icon('arrowLeft', 16)} ${esc(t('back'))}</button>
      <div style="margin-bottom:20px">
        <h1>${esc(t('loginTitle'))}</h1>
        <p class="auth-subtitle">${esc(t('loginSubtitle'))}</p>
      </div>
      <form class="form-stack" id="form-login">
        <div class="field">
          <label for="login-phone">${esc(t('phone'))}</label>
          <input class="input" id="login-phone" name="phone" type="tel" autocomplete="tel" placeholder="+994501000001" required>
        </div>
        <div class="field">
          <label for="login-pin">${esc(t('pin'))}</label>
          <input class="input pin-input" id="login-pin" name="pin" type="password" inputmode="numeric" pattern="[0-9]{4,8}" minlength="4" maxlength="8" autocomplete="current-password" placeholder="••••••" required>
        </div>
        <div class="form-error" id="auth-error" role="alert"></div>
        <button type="submit" class="btn full">${esc(t('signIn'))}</button>
      </form>
      <div class="auth-note">
        <button type="button" class="inline-link" data-auth-mode="claim">${esc(t('claimProfileLink'))}</button>
      </div>
    `;
  } else if (mode === 'register') {
    cardInner = `
      <button type="button" class="auth-back" data-auth-mode="landing">${icon('arrowLeft', 16)} ${esc(t('back'))}</button>
      <div style="margin-bottom:20px">
        <h1>${esc(t('regTitle'))}</h1>
        <p class="auth-subtitle">${esc(t('regSubtitle'))}</p>
      </div>
      <form class="form-stack" id="form-register">
        <div class="field-row">
          <div class="field">
            <label for="reg-fn">${esc(t('firstName'))}</label>
            <input class="input" id="reg-fn" name="first_name" autocomplete="given-name" required minlength="2" maxlength="60">
          </div>
          <div class="field">
            <label for="reg-ln">${esc(t('lastName'))}</label>
            <input class="input" id="reg-ln" name="last_name" autocomplete="family-name" required minlength="2" maxlength="60">
          </div>
        </div>
        <div class="field">
          <label for="reg-phone">${esc(t('phone'))}</label>
          <input class="input" id="reg-phone" name="phone" type="tel" autocomplete="tel" placeholder="+99450XXXXXXX" required>
        </div>
        <div class="field">
          <label for="reg-res">${esc(t('residence'))}</label>
          <input class="input" id="reg-res" name="residence" required minlength="2" maxlength="140">
        </div>
        <div class="form-error" id="auth-error" role="alert"></div>
        <button type="submit" class="btn full">${esc(t('regBtn'))}</button>
      </form>
    `;
  } else if (mode === 'registered') {
    const pin = state.issuedPin || '';
    cardInner = `
      <div class="auth-brand" style="margin-bottom:14px">
        <div class="mode-card-icon" style="width:52px;height:52px;margin-bottom:12px">${icon('user', 24)}</div>
        <h1>${esc(t('regSuccessTitle'))}</h1>
        <p class="auth-subtitle">${esc(t('regSuccessText'))}</p>
      </div>
      <div class="pin-reveal-box" style="margin-bottom:16px;justify-content:center;flex-direction:column;text-align:center">
        <span class="caption">${esc(t('myPinTitle'))}</span>
        <strong class="pin-digits num">${esc(pin)}</strong>
        ${state.issuedCode ? `<span class="caption">${esc(t('employeeCode'))}: ${esc(state.issuedCode)}</span>` : ''}
        <button type="button" class="btn secondary sm" id="btn-copy-issued">${esc(t('copyPin'))}</button>
      </div>
      <button type="button" class="btn full" id="btn-enter-crm">${esc(t('goToCrm'))}</button>
    `;
  } else if (mode === 'claim') {
    cardInner = `
      <button type="button" class="auth-back" data-auth-mode="login">${icon('arrowLeft', 16)} ${esc(t('back'))}</button>
      <div style="margin-bottom:20px">
        <h1>${esc(t('claimTitle'))}</h1>
        <p class="auth-subtitle">${esc(t('claimSubtitle'))}</p>
      </div>
      <form class="form-stack" id="form-claim">
        <div class="field">
          <label for="claim-phone">${esc(t('phone'))}</label>
          <input class="input" id="claim-phone" name="phone" type="tel" placeholder="+994501000011" required>
        </div>
        <div class="field">
          <label for="claim-code">${esc(t('inviteCode'))}</label>
          <input class="input" id="claim-code" name="invite_code" placeholder="PK-XXXX-XXXX" required>
        </div>
        <div class="field">
          <label for="claim-pin">${esc(t('newPin'))}</label>
          <input class="input pin-input" id="claim-pin" name="new_pin" type="password" inputmode="numeric" pattern="[0-9]{4,8}" minlength="4" maxlength="8" placeholder="••••••" required>
        </div>
        <div class="form-error" id="auth-error" role="alert"></div>
        <button type="submit" class="btn full">${esc(t('claimBtn'))}</button>
      </form>
    `;
  }

  root.innerHTML = `
    <div class="auth-screen">
      <div class="auth-topbar">
        ${brandMark()}
        <div class="topbar-right">
          ${renderDownloadButton()}
          ${renderThemeToggle()}
          ${renderFlagSwitch()}
        </div>
      </div>
      <div class="auth-center">
        <section class="auth-card">${cardInner}</section>
      </div>
    </div>
  `;

  root.querySelectorAll('[data-open-download]').forEach((btn) => {
    btn.addEventListener('click', () => openDownloadModal());
  });
  root.querySelectorAll('[data-toggle-theme]').forEach((btn) => {
    btn.addEventListener('click', () => onToggleTheme && onToggleTheme());
  });
  root.querySelectorAll('[data-set-lang]').forEach((btn) => {
    btn.addEventListener('click', () => onChangeLang(btn.dataset.setLang));
  });
  root.querySelectorAll('[data-auth-mode]').forEach((btn) => {
    btn.addEventListener('click', () => onChangeMode(btn.dataset.authMode));
  });

  const showAuthErr = (errEl, err) => {
    if (err.code === 'ACCOUNT_LOCKED' && err.data && err.data.locked_until) {
      const mins = Math.max(1, Math.ceil((Date.parse(err.data.locked_until) - Date.now()) / 60000));
      errEl.textContent = `${err.message} (${mins} ${getLocale() === 'az' ? 'dəq.' : 'мин.'})`;
    } else {
      errEl.textContent = err.message;
    }
  };

  const errEl = root.querySelector('#auth-error');
  const loginForm = root.querySelector('#form-login');
  if (loginForm) {
    loginForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      errEl.textContent = '';
      const fd = new FormData(loginForm);
      const submitBtn = loginForm.querySelector('button[type="submit"]');
      submitBtn.disabled = true;
      try {
        await api('/api/auth/login', {
          method: 'POST',
          body: { phone: fd.get('phone'), pin: fd.get('pin') },
        });
        await onAuthSuccess();
      } catch (err) {
        showAuthErr(errEl, err);
        submitBtn.disabled = false;
      }
    });
  }

  const regForm = root.querySelector('#form-register');
  if (regForm) {
    regForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      errEl.textContent = '';
      const fd = new FormData(regForm);
      const submitBtn = regForm.querySelector('button[type="submit"]');
      submitBtn.disabled = true;
      try {
        const res = await api('/api/auth/register', {
          method: 'POST',
          body: {
            first_name: fd.get('first_name'),
            last_name: fd.get('last_name'),
            phone: fd.get('phone'),
            residence: fd.get('residence'),
          },
        });
        state.issuedPin = res.issued_pin;
        state.issuedCode = res.employee_code;
        onChangeMode('registered');
      } catch (err) {
        showAuthErr(errEl, err);
        submitBtn.disabled = false;
      }
    });
  }

  const copyBtn = root.querySelector('#btn-copy-issued');
  if (copyBtn) {
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(state.issuedPin || '');
        toast(t('copied'), 'ok');
      } catch {
        toast(state.issuedPin || '', 'ok');
      }
    });
  }
  const enterBtn = root.querySelector('#btn-enter-crm');
  if (enterBtn) {
    enterBtn.addEventListener('click', async () => {
      state.issuedPin = null;
      state.issuedCode = null;
      await onAuthSuccess();
    });
  }

  const claimForm = root.querySelector('#form-claim');
  if (claimForm) {
    claimForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      errEl.textContent = '';
      const fd = new FormData(claimForm);
      const submitBtn = claimForm.querySelector('button[type="submit"]');
      submitBtn.disabled = true;
      try {
        await api('/api/auth/claim', {
          method: 'POST',
          body: { phone: fd.get('phone'), invite_code: fd.get('invite_code'), new_pin: fd.get('new_pin') },
        });
        await onAuthSuccess();
      } catch (err) {
        showAuthErr(errEl, err);
        submitBtn.disabled = false;
      }
    });
  }
}
