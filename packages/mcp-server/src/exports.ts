/**
 * 公共导出 - 供 CLI 等其他包使用
 */
export { ExtensionBridge } from './ws-bridge.js'
export {
  getConfigDir,
  getConfigPath,
  readLocalConfig,
  saveLocalConfig,
  resolveToken,
  runBrowserPairing,
  openUrlInBrowser,
  type WechatsyncLocalConfig,
  type BrowserPairingOptions,
} from './config.js'
export {
  PLATFORM_TITLE_LIMITS,
  MIN_EXTENSION_VERSION_FOR_OVERRIDES,
  compareSemver,
  checkExtensionSupportsOverrides,
  resolveArticleLocalImages,
  splitPlatformsByPreflight,
  enrichSyncResult,
  recordSyncAndGetMilestoneTip,
  type AgentErrorInfo,
  type EnrichedSyncResult,
  type PlatformArticleOverride,
} from './rules.js'
export type { PlatformInfo, SyncResult, RequestMessage, ResponseMessage } from './types.js'
