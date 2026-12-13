(() => {
  const form = document.getElementById("login-form");
  const userInput = document.getElementById("login-username");
  const passInput = document.getElementById("login-password");
  const errorEl = document.getElementById("login-error");
  const submitBtn = document.getElementById("login-submit");
  const ORIGINAL_SUBMIT_LABEL = "登录";
  let isBusy = false;
  let lastErrorSource = "";

  function t(message) {
    return window.webclxI18n?.translate?.(message) || message;
  }

  function setCanonicalText(el, sourceText) {
    if (!el) return;
    if (window.webclxI18n?.setText) {
      window.webclxI18n.setText(el, sourceText);
      return;
    }
    el.textContent = t(sourceText);
  }

  // 从 URL 参数读取登录后跳转目标，默认回首页。
  function redirectTarget() {
    const params = new URLSearchParams(window.location.search);
    const next = params.get("next");
    if (next && next.startsWith("/") && !next.startsWith("//")) {
      return next;
    }
    return "/";
  }

  function showError(message) {
    if (!errorEl) return;
    lastErrorSource = String(message || "");
    setCanonicalText(errorEl, lastErrorSource);
    errorEl.hidden = false;
  }

  function setBusy(busy) {
    isBusy = Boolean(busy);
    if (!submitBtn) return;
    submitBtn.disabled = isBusy;
    setCanonicalText(submitBtn, isBusy ? "登录中…" : ORIGINAL_SUBMIT_LABEL);
  }

  window.addEventListener("webclx:locale-change", () => {
    setBusy(isBusy);
    if (errorEl && !errorEl.hidden && lastErrorSource) {
      setCanonicalText(errorEl, lastErrorSource);
    }
  });

  async function redirectAuthenticatedSession() {
    try {
      const response = await fetch("/api/auth/session", { cache: "no-store" });
      if (!response.ok) return;
      const session = await response.json();
      if (session?.authenticated) {
        window.location.assign(redirectTarget());
      }
    } catch {}
  }

  async function loginWithCrossInstanceTicket() {
    const params = new URLSearchParams(window.location.search);
    const ticket = params.get("cross_instance_ticket");
    if (!ticket) return;

    setBusy(true);
    try {
      const response = await fetch("/api/auth/cross-instance-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ticket }),
      });
      if (!response.ok) {
        showError((await response.text()) || "跨实例免登录失败");
        setBusy(false);
        return;
      }
      window.location.assign(redirectTarget());
    } catch {
      showError("跨实例免登录网络错误");
      setBusy(false);
    }
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    lastErrorSource = "";
    errorEl.hidden = true;
    setBusy(true);

    const username = userInput.value.trim();
    const password = passInput.value;

    if (!username || !password) {
      showError("请输入账号和密码");
      setBusy(false);
      return;
    }

    try {
      const response = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
      });

      if (!response.ok) {
        const message = await response.text();
        showError(message || "登录失败，请检查账号和密码");
        setBusy(false);
        return;
      }

      // 登录成功，cookie 已由服务端设置，跳转目标页。
      window.location.assign(redirectTarget());
    } catch {
      showError("网络错误，请稍后重试");
      setBusy(false);
    }
  });

  // 自动聚焦用户名输入框。
  userInput.focus();
  void redirectAuthenticatedSession();
  void loginWithCrossInstanceTicket();
})();
