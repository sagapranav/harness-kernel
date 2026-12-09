/**
 * The version of this kernel, equal to the `version` in its `package.json`.
 * A host can record it with a run (for example as
 * `EnvironmentRecord.harness.version`, or in its own metadata) to say which
 * kernel wrote a journal, without reading `node_modules`. The kernel does not
 * write it into any event itself. A test pins it to `package.json`.
 */
export const KERNEL_VERSION = "0.3.2";
