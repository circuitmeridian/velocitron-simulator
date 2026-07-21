export {
  SHARE_COMPRESSED_BYTE_LIMIT,
  SHARE_FRAGMENT_CHARACTER_LIMIT,
  SHARE_FRAGMENT_ERROR_KINDS,
  SHARE_FRAGMENT_PREFIX,
  SHARE_PAYLOAD_CHARACTER_LIMIT,
  SHARE_SOURCE_BYTE_LIMIT,
  ShareFragmentError,
  decodeShareFragment,
  encodeShareFragment,
  type ShareFragmentErrorKind,
} from "./codec";

export {
  createShareLinkManager,
  createShareUrl,
  loadInitialSharedSource,
  type RevisionedShareSource,
  type ShareClipboard,
  type ShareHashLocation,
  type ShareHistory,
  type ShareLinkManager,
  type ShareLinkManagerOptions,
  type ShareTimer,
  type ShareUrlLocation,
} from "./browser";
