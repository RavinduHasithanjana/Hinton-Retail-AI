import type { HintonBridge } from '../preload/index';

/**
 * Typed view of window.hinton. The renderer has NO other access to
 * Electron/Node capabilities.
 */
declare global {
  interface Window {
    hinton: HintonBridge;
  }
}

export type {};
