/**
 * Over stdio, stdout IS the MCP channel: one stray line corrupts the protocol. bb.js and other
 * libraries print progress with console.log, so route every console method to stderr. Import
 * this before anything else in the serve path.
 */
const toStderr = (...args: unknown[]) => console.error(...args);
console.log = toStderr;
console.info = toStderr;
console.debug = toStderr;
console.warn = toStderr;
export {};
