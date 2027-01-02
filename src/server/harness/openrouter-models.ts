export const DEFAULT_OPENROUTER_MODEL = "deepseek/deepseek-v4.1-flash";

/** A short preview when discovery fails. Availability comes from the live catalog. */
export const OPENROUTER_BACKUP_MODELS = [
  { id: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash (Dec 14)" },
  { id: DEFAULT_OPENROUTER_MODEL, name: "DeepSeek V4.1 Flash" },
  { id: "z-ai/glm-5.3-flash", name: "GLM 5.3 Flash" },
  { id: "moonshotai/kimi-k3.2-flash", name: "Kimi K3.2 Flash" },
  { id: "deepseek/deepseek-v4-pro", name: "DeepSeek V4 Pro" },
] as const;
