import { createEncoder as encode } from "./gif_encoder";
export interface GifOptions {
  width: number;
  height: number;
  sampleFrames: Uint8ClampedArray[];
  repeat: number;
  useDelta: boolean;
}
export function createEncoder(options: GifOptions) {
  return encode(options);
}
