/**
 * flatbuffers 25.1.24 的最小类型声明（该版本不带自带类型）。
 * 只声明我们用到的部分；方法名与 Blitz 移植的生成代码一致。
 */
declare module 'flatbuffers' {
  export class ByteBuffer {
    constructor(buf?: Uint8Array | ArrayBuffer | number | null);
    position(): number;
    bytes(): Uint8Array;
    readInt32(offset: number): number;
    readInt8(offset: number): number;
    /** 32 位浮点（uiScale 等字段；Blitz 生成代码同样用 readFloat32） */
    readFloat32(offset: number): number;
    /** vtable 字段偏移读取（生成代码里的 __offset） */
    __offset(tablePos: number, vtableOffset: number): number;
    __string(offset: number, encoding?: string): string | null;
    __indirect(offset: number): number;
    getBufferIdentifier(): string | null;
  }

  export class Builder {
    createString(str: string): number;
    startObject(numFields: number): void;
    addFieldOffset(fieldId: number, offset: number, delta: number): void;
    addFieldInt8(fieldId: number, value: number, defaultValue: number): void;
    endObject(): number;
    finish(rootOffset?: number | null, identifier?: string | null): void;
    dataBuffer(): ByteBuffer;
  }

  export const SIZE_PREFIX_LENGTH: number;

  const flatbuffers: {
    Builder: typeof Builder;
    ByteBuffer: typeof ByteBuffer;
    SIZE_PREFIX_LENGTH: number;
  };
  export default flatbuffers;
}