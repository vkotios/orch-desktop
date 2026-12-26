export interface PrepareRuntimeOptions {
  manifestPath?: string;
  sourceRoot?: string;
  outputDir?: string;
  fetchImpl?: typeof fetch;
  retryAttempts?: number;
  retryDelayMs?: number;
  sleepImpl?: (ms: number) => Promise<void>;
}
export interface PrepareRuntimeResult {
  version: string;
  outputDir: string;
}
export declare function prepareRuntime(options?: PrepareRuntimeOptions): Promise<PrepareRuntimeResult>;
