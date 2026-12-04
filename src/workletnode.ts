export type CompileData = {
  samplerate: number;
  buffersize: number;
  src: string;
  moduleBaseUrl: string;
  libBaseUrl: string;
  virtualFiles: Array<{ path: string; content: string }>;
};
export class MimiumProcessorNode extends AudioWorkletNode {
  private data: CompileData | null = null;
  private resolveCompileReady: (() => void) | null = null;
  private rejectCompileReady: ((reason?: unknown) => void) | null = null;
  private compileReady: Promise<void>;
  private nextRecompileId = 0;
  private pendingRecompiles = new Map<
    number,
    { resolve: () => void; reject: (reason?: unknown) => void }
  >();

  constructor(context: BaseAudioContext, name: string, options?: AudioWorkletNodeOptions) {
    super(context, name, options);
    this.compileReady = new Promise<void>((resolve, reject) => {
      this.resolveCompileReady = resolve;
      this.rejectCompileReady = reject;
    });
  }

  waitForCompile(): Promise<void> {
    return this.compileReady;
  }

  init(wasmBinary: ArrayBuffer, data: CompileData) {
    this.data = data;

    // console.log(
    //   `Compiledata : ${data.samplerate}, ${data.buffersize}, ${data.src}`
    // );
    this.port.onmessage = (event: MessageEvent) => {
      this.onmessage(event.data);
    };
    this.port.postMessage({
      type: "send-wasm-module",
      data: wasmBinary,
    });
    // Handle an uncaught exception thrown in the Processor.
    this.onprocessorerror = (err) => {
      console.log(
        `An error from AudioWorkletProcessor.process() occurred: ${err}`
      );
    };
  }

  /**
   * Hot-swap the running program with new source code.
   * Internal states (delay buffers, oscillator phases, etc.) are carried over
   * to the new program as much as possible by state-tree based migration.
   * The current program keeps running if the update fails.
   *
   * The source is compiled on the audio thread, which may cause a dropout.
   * Prefer `updateMimiumAudioWorklet`, which compiles on the calling thread.
   */
  recompile(
    src: string,
    virtualFiles: Array<{ path: string; content: string }> = []
  ): Promise<void> {
    return this.requestUpdate("recompile", { src, virtualFiles });
  }

  /**
   * Hot-swap the running program with the one compiled by `compile_program` of
   * mimium-web. Ownership of the buffer is transferred to the audio thread.
   */
  swapProgram(program: Uint8Array): Promise<void> {
    return this.requestUpdate("swap-program", { program }, [program.buffer]);
  }

  private requestUpdate(
    type: "recompile" | "swap-program",
    data: object,
    transfer: Transferable[] = []
  ): Promise<void> {
    const requestId = this.nextRecompileId++;
    return new Promise<void>((resolve, reject) => {
      this.pendingRecompiles.set(requestId, { resolve, reject });
      this.port.postMessage({ type, data: { requestId, ...data } }, transfer);
    });
  }

  onmessage(event: MessageEvent) {
    switch (event.type) {
      case "start_loading": {
        console.log("start loading wasm module");
        break;
      }
      case "wasm-module-loaded": {
        console.log("wasm module loaded");
        this.port.postMessage({
          type: "compile",
          data: this.data,
        });
        break;
      }
      case "stop": {
        this.disconnect();
        break;
      }
      case "compile_finished":
        this.channelCount = event.data.output_channels;
        console.log(`output channels: ${this.channelCount}`);
        if ((event.data.output_channels ?? 0) <= 0) {
          const error = new Error("compile finished with zero output channels");
          this.rejectCompileReady?.(error);
          this.dispatchEvent(
            new CustomEvent("mimium-runtime-error", {
              detail: { message: error.message },
            })
          );
          this.resolveCompileReady = null;
          this.rejectCompileReady = null;
          break;
        }
        this.resolveCompileReady?.();
        this.resolveCompileReady = null;
        this.rejectCompileReady = null;
        break;
      case "compile_error":
        console.error(`compile error: ${event.data.message}`);
        this.dispatchEvent(
          new CustomEvent("mimium-runtime-error", {
            detail: { message: event.data.message },
          })
        );
        this.rejectCompileReady?.(new Error(event.data.message));
        this.resolveCompileReady = null;
        this.rejectCompileReady = null;
        break;
      case "recompile_finished": {
        const pending = this.pendingRecompiles.get(event.data.requestId);
        this.pendingRecompiles.delete(event.data.requestId);
        if ((event.data.output_channels ?? 0) > 0) {
          this.channelCount = event.data.output_channels;
        }
        pending?.resolve();
        break;
      }
      case "recompile_error": {
        console.error(`recompile error: ${event.data.message}`);
        const pending = this.pendingRecompiles.get(event.data.requestId);
        this.pendingRecompiles.delete(event.data.requestId);
        pending?.reject(new Error(event.data.message));
        break;
      }
      case "runtime_error":
        console.error(`runtime error: ${event.data.message}`);
        this.dispatchEvent(
          new CustomEvent("mimium-runtime-error", {
            detail: { message: event.data.message },
          })
        );
        break;
      case "error_wasm_load":
        this.rejectCompileReady?.(
          new Error(event.data?.data?.message ?? "failed to load wasm module")
        );
        this.resolveCompileReady = null;
        this.rejectCompileReady = null;
        break;
    }
  }
}
