export type ConnectionStatus = "connected" | "disconnected" | "connecting" | "reconnecting";

export const connectionLabels: Record<ConnectionStatus, string> = {
  connected: "已连接",
  connecting: "正在连接",
  reconnecting: "正在重新连接",
  disconnected: "未连接",
};

export function normalizeLoginEmail(email: string): string {
  return email.trim();
}

export function canSubmitLogin(email: string, password: string, pending: boolean): boolean {
  return Boolean(normalizeLoginEmail(email) && password && !pending);
}

export function isConnecting(status: ConnectionStatus): boolean {
  return status === "connecting" || status === "reconnecting";
}
