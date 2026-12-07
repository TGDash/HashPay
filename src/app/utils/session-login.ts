import { nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { ApiError, api } from "@/app/api";
import { appT } from "@/app/i18n";
import { copyText, type CopyMessage } from "@/app/utils/clipboard";

export function isTelegramMiniApp() {
  return Boolean(telegramInitData());
}

function telegramInitData() {
  return window.Telegram?.WebApp?.initData || "";
}

export async function readSession() {
  return api.silent.session.current().catch(() => null);
}

export async function loginWithTelegram() {
  const initData = telegramInitData();
  if (!initData) return null;
  return api.silent.session.telegram(initData).catch(() => null);
}

export async function logoutSession() {
  await api.silent.session.logout().catch(() => null);
}

export function useSessionLogin(options: {
  onAuthenticated: () => void;
  message?: CopyMessage;
}) {
  const code = ref("");
  const challenge = ref("");
  const command = ref("");
  const expiresAt = ref(0);
  const status = ref("");
  const commandWrap = ref<HTMLElement | null>(null);
  let pollTimer: ReturnType<typeof setInterval> | undefined;

  function stopPolling() {
    if (!pollTimer) return;
    clearInterval(pollTimer);
    pollTimer = undefined;
  }

  async function startCodeLogin() {
    stopPolling();
    try {
      const result = await api.silent.session.createCode();
      code.value = result.pin;
      challenge.value = result.challenge;
      command.value = result.command;
      expiresAt.value = result.expiresAt;
      status.value = appT("login.waiting");
      await checkCodeLogin();
      pollTimer = setInterval(() => void checkCodeLogin(), 2000);
    } catch (error) {
      status.value = error instanceof Error ? error.message : appT("login.pin_create_failed");
    }
  }

  async function checkCodeLogin() {
    if (!code.value || !challenge.value) return;
    if (expiresAt.value && Math.floor(Date.now() / 1000) > expiresAt.value) {
      await startCodeLogin();
      return;
    }
    try {
      const result = await api.silent.session.checkCode(code.value, challenge.value);
      if (!result.authenticated) return;
      stopPolling();
      status.value = appT("login.pin_success");
      options.onAuthenticated();
    } catch (error) {
      // Two login tabs on one IP can exceed the limit; skip this tick instead of giving up.
      if (error instanceof ApiError && error.status === 429) return;
      // The request expired or the admin denied it: issue a fresh PIN instead of stopping.
      if (error instanceof ApiError && error.key === "errors.login_challenge_expired") {
        await startCodeLogin();
        return;
      }
      stopPolling();
      status.value = error instanceof Error ? error.message : appT("login.pin_check_failed");
    }
  }

  async function selectCommand() {
    await nextTick();
    const input = commandWrap.value?.querySelector("input");
    input?.focus();
    input?.select();
  }

  async function copyCommand() {
    if (!command.value) return;
    if (!await copyText(command.value, { message: options.message })) await selectCommand();
  }

  onMounted(() => {
    void startCodeLogin();
  });

  onBeforeUnmount(stopPolling);

  return {
    command,
    commandWrap,
    copyCommand,
    status,
  };
}
