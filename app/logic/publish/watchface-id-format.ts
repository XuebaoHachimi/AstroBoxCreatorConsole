export const WATCHFACE_ID_LENGTH = 12;
export const WATCHFACE_ID_PREFIX = "9798";

const WATCHFACE_ID_PATTERN = /^\d{12}$/;

export function generateWatchfaceId(): string {
  const randomLength = WATCHFACE_ID_LENGTH - WATCHFACE_ID_PREFIX.length;
  const random = new Uint32Array(randomLength);
  crypto.getRandomValues(random);
  return `${WATCHFACE_ID_PREFIX}${Array.from(random, (v) => String(v % 10)).join("")}`;
}

export function validateWatchfaceIdFormat(id: string): string | null {
  const normalized = id.trim();
  if (!normalized) return "请填写资源 ID";
  if (!/^\d+$/.test(normalized)) return "表盘 ID 必须为纯数字";
  if (normalized.length !== WATCHFACE_ID_LENGTH)
    return `表盘 ID 长度必须是 ${WATCHFACE_ID_LENGTH} 位`;
  if (!normalized.startsWith(WATCHFACE_ID_PREFIX))
    return `表盘 ID 必须以 ${WATCHFACE_ID_PREFIX} 开头`;
  if (!WATCHFACE_ID_PATTERN.test(normalized))
    return `表盘 ID 必须是 ${WATCHFACE_ID_LENGTH} 位纯数字`;
  return null;
}

export function normalizeWatchfaceIdInput(value: string): string {
  return value.replace(/\D+/g, "").slice(0, WATCHFACE_ID_LENGTH);
}
