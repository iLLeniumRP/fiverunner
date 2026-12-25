// quickjs-emscripten's interface, with the bytecode of scripts: FiveRunner compiles each script
// of JavaScript once and runs its bytecode in every runtime that loads it, since QuickJS takes
// longer to parse the bundles of resources than to run them.
#include "interface.c"

#include <emscripten/stack.h>
#include <math.h>
#include <stdlib.h>

// Compiles a global script without running it, as JS_Eval would run it, and gives its bytecode
// as an ArrayBuffer, or the exception that compiling it threw.
JSValue *QTS_CompileScript(JSContext *ctx, BorrowedHeapChar *js_code, size_t js_code_length, const char *filename) {
  JSValue fun = JS_Eval(ctx, js_code, js_code_length, filename, JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_COMPILE_ONLY);
  if (JS_IsException(fun)) {
    return jsvalue_to_heap(fun);
  }
  size_t length;
  uint8_t *bytes = JS_WriteObject(ctx, &length, fun, JS_WRITE_OBJ_BYTECODE);
  JS_FreeValue(ctx, fun);
  if (bytes == NULL) {
    return jsvalue_to_heap(JS_EXCEPTION);
  }
  JSValue buffer = JS_NewArrayBufferCopy(ctx, bytes, length);
  js_free(ctx, bytes);
  return jsvalue_to_heap(buffer);
}

// In native/quickjs-engine.c.
int fiverunner_read_globals(JSContext *ctx, JSValueConst script);

// Runs the bytecode of a global script that QTS_CompileScript gave, in the global scope, as
// JS_Eval runs its source, and gives what it gave or threw.
JSValue *QTS_EvalScript(JSContext *ctx, JSValueConst *bytecode) {
  size_t length;
  uint8_t *bytes = JS_GetArrayBuffer(ctx, &length, *bytecode);
  if (bytes == NULL) {
    return jsvalue_to_heap(JS_EXCEPTION);
  }
  JSValue fun = JS_ReadObject(ctx, bytes, length, JS_READ_OBJ_BYTECODE);
  if (JS_IsException(fun)) {
    return jsvalue_to_heap(fun);
  }
  if (fiverunner_read_globals(ctx, fun)) {
    JS_FreeValue(ctx, fun);
    return jsvalue_to_heap(JS_EXCEPTION);
  }
  return jsvalue_to_heap(JS_EvalFunction(ctx, fun));
}

// The text and the msgpack of js/citizen.js, which every event, export and state bag of a
// resource goes through, and which take QuickJS far longer to interpret than to call.

// How much of the stack a codec leaves to what it calls, and how deep the values that it takes
// nest, as they may without end: the stack of the host, which none can measure, ends too.
#define CODEC_STACK_ROOM (768 * 1024)
#define CODEC_DEPTH 1000

static JSClassID codec_object_class;
static JSClassID codec_array_class;
static JSClassID codec_buffer_class;

static int codec_check_stack(JSContext *ctx, int depth) {
  if (depth < CODEC_DEPTH && emscripten_stack_get_free() >= CODEC_STACK_ROOM) {
    return 0;
  }
  JS_ThrowInternalError(ctx, "stack overflow");
  return -1;
}

// The bytes that a typed array of bytes is a view of, which *buffer keeps, or NULL if it threw.
static const uint8_t *codec_view(JSContext *ctx, JSValueConst view, size_t *length, JSValue *buffer) {
  size_t offset, size;
  *buffer = JS_GetTypedArrayBuffer(ctx, view, &offset, length, NULL);
  if (JS_IsException(*buffer)) {
    return NULL;
  }
  const uint8_t *bytes = JS_GetArrayBuffer(ctx, &size, *buffer);
  if (bytes == NULL) {
    JS_FreeValue(ctx, *buffer);
    *buffer = JS_UNDEFINED;
    return NULL;
  }
  return bytes + offset;
}

// Text of bytes from start to end, in a buffer that ends at limit. Bytes that are no UTF-8 give
// the chars of the bits they have, as js/citizen.js has it, and no replacement characters.
static JSValue codec_text(JSContext *ctx, const uint8_t *bytes, size_t start, size_t end, size_t limit) {
  size_t i = start;
  while (i < end) {
    uint8_t byte = bytes[i];
    if (byte < 0x80) {
      i++;
      continue;
    }
    size_t more = byte >= 0xf0 ? 3 : byte >= 0xe0 ? 2 : 1;
    uint32_t code = byte & (0x3f >> more);
    if (byte < 0xc2 || byte > 0xf4 || i + more >= end) {
      break;
    }
    size_t at = 1;
    for (; at <= more && (bytes[i + at] & 0xc0) == 0x80; at++) {
      code = code << 6 | (bytes[i + at] & 63);
    }
    if (at <= more || code < (more == 3 ? 0x10000 : more == 2 ? 0x800 : 0x80) || code > 0x10ffff) {
      break;
    }
    i += more + 1;
  }
  if (i >= end) {
    return JS_NewStringLen(ctx, (const char *)bytes + start, end - start);
  }
  // No char takes more bytes than it came of, but for single bytes from 0x80, which take two.
  uint8_t *text = js_malloc(ctx, (end - start) * 2 + 4);
  if (text == NULL) {
    return JS_EXCEPTION;
  }
  size_t length = 0;
#define CODEC_BITS(at) ((at) < limit ? bytes[at] & 63u : 0u)
  for (i = start; i < end;) {
    uint32_t code = bytes[i++];
    if (code >= 0xf0) {
      code = (code & 7) << 18 | CODEC_BITS(i) << 12 | CODEC_BITS(i + 1) << 6 | CODEC_BITS(i + 2);
      i += 3;
    } else if (code >= 0xe0) {
      code = (code & 15) << 12 | CODEC_BITS(i) << 6 | CODEC_BITS(i + 1);
      i += 2;
    } else if (code >= 0xc0) {
      code = (code & 31) << 6 | CODEC_BITS(i);
      i++;
    }
    if (code > 0x10ffff) {
      js_free(ctx, text);
      return JS_ThrowRangeError(ctx, "invalid code point");
    }
    if (code < 0x80) {
      text[length++] = code;
    } else if (code < 0x800) {
      text[length++] = 0xc0 | code >> 6;
      text[length++] = 0x80 | (code & 63);
    } else if (code < 0x10000) {
      text[length++] = 0xe0 | code >> 12;
      text[length++] = 0x80 | (code >> 6 & 63);
      text[length++] = 0x80 | (code & 63);
    } else {
      text[length++] = 0xf0 | code >> 18;
      text[length++] = 0x80 | (code >> 12 & 63);
      text[length++] = 0x80 | (code >> 6 & 63);
      text[length++] = 0x80 | (code & 63);
    }
  }
#undef CODEC_BITS
  JSValue result = JS_NewStringLen(ctx, (const char *)text, length);
  js_free(ctx, text);
  return result;
}

// encodeText(text): its UTF-8, as an ArrayBuffer.
static JSValue codec_encode_text(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  size_t length;
  const char *text = JS_ToCStringLen(ctx, &length, argv[0]);
  if (text == NULL) {
    return JS_EXCEPTION;
  }
  JSValue buffer = JS_NewArrayBufferCopy(ctx, (const uint8_t *)text, length);
  JS_FreeCString(ctx, text);
  return buffer;
}

// decodeText(bytes): the text of a Uint8Array.
static JSValue codec_decode_text(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  size_t length;
  JSValue buffer;
  const uint8_t *bytes = codec_view(ctx, argv[0], &length, &buffer);
  if (bytes == NULL) {
    // An empty buffer has no bytes to point at.
    if (JS_IsException(buffer)) {
      return JS_EXCEPTION;
    }
    JS_FreeValue(ctx, JS_GetException(ctx));
    return JS_NewStringLen(ctx, "", 0);
  }
  JSValue text = codec_text(ctx, bytes, 0, length, length);
  JS_FreeValue(ctx, buffer);
  return text;
}

typedef struct {
  JSContext *ctx;
  uint8_t *bytes;
  size_t length;
  size_t room;
  int depth;
  // Gives the reference of a function, as text.
  JSValueConst reference;
  // Gives the bytes of what is no array and no plain object as an ArrayBuffer, or undefined if it has none.
  JSValueConst binary;
} CodecWriter;

static int codec_reserve(CodecWriter *w, size_t size) {
  if (w->length + size <= w->room) {
    return 0;
  }
  size_t room = w->room * 2;
  while (room < w->length + size) {
    room *= 2;
  }
  uint8_t *bytes = js_realloc(w->ctx, w->bytes, room);
  if (bytes == NULL) {
    return -1;
  }
  w->bytes = bytes;
  w->room = room;
  return 0;
}

static int codec_byte(CodecWriter *w, uint8_t byte) {
  if (codec_reserve(w, 1)) {
    return -1;
  }
  w->bytes[w->length++] = byte;
  return 0;
}

static int codec_raw(CodecWriter *w, const void *bytes, size_t length) {
  if (codec_reserve(w, length)) {
    return -1;
  }
  if (length > 0) {
    memcpy(w->bytes + w->length, bytes, length);
  }
  w->length += length;
  return 0;
}

// A header byte and the lowest `size` bytes of `value`, which msgpack has highest first.
static int codec_header(CodecWriter *w, uint8_t header, uint64_t value, int size) {
  if (codec_reserve(w, 9)) {
    return -1;
  }
  w->bytes[w->length++] = header;
  for (int i = size - 1; i >= 0; i--) {
    w->bytes[w->length++] = value >> (i * 8);
  }
  return 0;
}

// A header with a size, of the smallest of the forms that are given.
static int codec_sized(CodecWriter *w, size_t size, uint8_t small, uint8_t medium, uint8_t large) {
  if (small != 0 && size < 0x100) {
    return codec_header(w, small, size, 1);
  }
  return size < 0x10000 ? codec_header(w, medium, size, 2) : codec_header(w, large, size, 4);
}

static int codec_write_text(CodecWriter *w, const char *text, size_t length) {
  int failed = length < 32 ? codec_byte(w, 0xa0 | length) : codec_sized(w, length, 0xd9, 0xda, 0xdb);
  return failed ? -1 : codec_raw(w, text, length);
}

static int codec_number(CodecWriter *w, double value) {
  if (!(value >= INT32_MIN && value <= INT32_MAX && value == (int32_t)value)) {
    uint64_t bits;
    memcpy(&bits, &value, 8);
    return codec_header(w, 0xcb, bits, 8);
  }
  int32_t whole = (int32_t)value;
  if (whole >= -32 && whole < 0x80) {
    return codec_byte(w, (uint8_t)whole);
  }
  return codec_header(w, 0xd2, (uint32_t)whole, 4);
}

// An extension of `type`, whose body is the text that `text` converts to, which this frees.
static int codec_ext(CodecWriter *w, int32_t type, JSValue text) {
  size_t length;
  if (JS_IsException(text)) {
    return -1;
  }
  const char *body = JS_ToCStringLen(w->ctx, &length, text);
  JS_FreeValue(w->ctx, text);
  if (body == NULL) {
    return -1;
  }
  int failed = codec_sized(w, length, 0xc7, 0xc8, 0xc9) || codec_byte(w, type) || codec_raw(w, body, length);
  JS_FreeCString(w->ctx, body);
  return failed ? -1 : 0;
}

static int codec_write(CodecWriter *w, JSValueConst value);
static int codec_write_nested(CodecWriter *w, JSValueConst value);

// Writes a value that this frees, unless getting it threw.
static int codec_write_free(CodecWriter *w, JSValue value) {
  if (JS_IsException(value)) {
    return -1;
  }
  int failed = codec_write(w, value);
  JS_FreeValue(w->ctx, value);
  return failed;
}

static int codec_write_array(CodecWriter *w, JSValueConst value) {
  JSContext *ctx = w->ctx;
  int64_t length;
  JSValue counted = JS_GetPropertyStr(ctx, value, "length");
  int unknown = JS_IsException(counted) || JS_ToInt64(ctx, &length, counted);
  JS_FreeValue(ctx, counted);
  if (unknown) {
    return -1;
  }
  if (length < 16 ? codec_byte(w, 0x90 | length) : codec_sized(w, length, 0, 0xdc, 0xdd)) {
    return -1;
  }
  for (int64_t i = 0; i < length; i++) {
    if (codec_write_free(w, JS_GetPropertyUint32(ctx, value, i))) {
      return -1;
    }
  }
  return 0;
}

static int codec_write_object(CodecWriter *w, JSValueConst value) {
  JSContext *ctx = w->ctx;
  JSValue pack = JS_GetPropertyStr(ctx, value, "__pack");
  if (JS_IsException(pack)) {
    return -1;
  }
  if (JS_IsFunction(ctx, pack)) {
    int32_t type = 0;
    JSValue ext = JS_GetPropertyStr(ctx, value, "__ext");
    int failed = JS_IsException(ext) || JS_ToInt32(ctx, &type, ext);
    JS_FreeValue(ctx, ext);
    failed = failed || codec_ext(w, type, JS_Call(ctx, pack, value, 0, NULL));
    JS_FreeValue(ctx, pack);
    return failed ? -1 : 0;
  }
  JS_FreeValue(ctx, pack);
  JSPropertyEnum *keys = NULL;
  uint32_t count = 0;
  // Symbols pack as empty maps, as they have no keys.
  if (JS_IsObject(value) && JS_GetOwnPropertyNames(ctx, &keys, &count, value, JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY)) {
    return -1;
  }
  int failed = count < 16 ? codec_byte(w, 0x80 | count) : codec_sized(w, count, 0, 0xde, 0xdf);
  for (uint32_t i = 0; i < count && !failed; i++) {
    size_t length;
    const char *key = JS_AtomToCStringLen(ctx, &length, keys[i].atom);
    failed = key == NULL || codec_write_text(w, key, length);
    JS_FreeCString(ctx, key);
    failed = failed || codec_write_free(w, JS_GetProperty(ctx, value, keys[i].atom));
  }
  JS_FreePropertyEnum(ctx, keys, count);
  return failed ? -1 : 0;
}

static int codec_write(CodecWriter *w, JSValueConst value) {
  JSContext *ctx = w->ctx;
  if (JS_IsNull(value) || JS_IsUndefined(value)) {
    return codec_byte(w, 0xc0);
  }
  if (JS_IsBool(value)) {
    return codec_byte(w, JS_VALUE_GET_BOOL(value) ? 0xc3 : 0xc2);
  }
  if (JS_IsNumber(value)) {
    double number;
    return JS_ToFloat64(ctx, &number, value) ? -1 : codec_number(w, number);
  }
  if (JS_IsString(value) || JS_IsBigInt(ctx, value)) {
    size_t length;
    const char *text = JS_ToCStringLen(ctx, &length, value);
    if (text == NULL) {
      return -1;
    }
    int failed = JS_IsString(value) ? codec_write_text(w, text, length) : codec_number(w, strtod(text, NULL));
    JS_FreeCString(ctx, text);
    return failed;
  }
  if (codec_check_stack(ctx, w->depth)) {
    return -1;
  }
  w->depth++;
  int failed = codec_write_nested(w, value);
  w->depth--;
  return failed;
}

static int codec_write_nested(CodecWriter *w, JSValueConst value) {
  JSContext *ctx = w->ctx;
  if (JS_IsFunction(ctx, value)) {
    return codec_ext(w, 10, JS_Call(ctx, w->reference, JS_UNDEFINED, 1, &value));
  }
  JSClassID class = JS_GetClassID(value);
  if (class == codec_array_class) {
    return codec_write_array(w, value);
  }
  if (class != codec_object_class && JS_IsObject(value)) {
    JSValue buffer = JS_Call(ctx, w->binary, JS_UNDEFINED, 1, &value);
    if (JS_IsException(buffer)) {
      return -1;
    }
    if (!JS_IsUndefined(buffer)) {
      size_t length;
      const uint8_t *bytes = JS_GetArrayBuffer(ctx, &length, buffer);
      if (bytes == NULL) {
        JS_FreeValue(ctx, JS_GetException(ctx));
        length = 0;
      }
      int failed = codec_sized(w, length, 0xc4, 0xc5, 0xc6) || codec_raw(w, bytes, length);
      JS_FreeValue(ctx, buffer);
      return failed ? -1 : 0;
    }
    int array = JS_IsArray(ctx, value);
    if (array != 0) {
      return array < 0 ? -1 : codec_write_array(w, value);
    }
  }
  return codec_write_object(w, value);
}

static void codec_free(JSRuntime *rt, void *opaque, void *bytes) {
  js_free_rt(rt, bytes);
}

// pack(value, reference, binary): the msgpack of a value, as an ArrayBuffer.
static JSValue codec_pack(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  CodecWriter w = {.ctx = ctx, .room = 256, .reference = argv[1], .binary = argv[2]};
  w.bytes = js_malloc(ctx, w.room);
  if (w.bytes == NULL) {
    return JS_EXCEPTION;
  }
  if (codec_write(&w, argv[0])) {
    js_free(ctx, w.bytes);
    return JS_EXCEPTION;
  }
  uint8_t *bytes = js_realloc(ctx, w.bytes, w.length);
  if (bytes == NULL) {
    js_free(ctx, w.bytes);
    return JS_EXCEPTION;
  }
  return JS_NewArrayBuffer(ctx, bytes, w.length, codec_free, NULL, 0);
}

typedef struct {
  JSContext *ctx;
  const uint8_t *bytes;
  size_t at;
  size_t length;
  int depth;
  // Gives the value of an extension of a type, by its body, and that of bytes, whose type is undefined.
  JSValueConst extend;
} CodecReader;

static JSValue codec_read(CodecReader *r);

// The next `size` bytes, highest first, or -1 if there are less, which throws.
static int codec_take(CodecReader *r, int size, uint64_t *value) {
  if (r->length - r->at < (size_t)size) {
    JS_ThrowRangeError(r->ctx, "out of bound");
    return -1;
  }
  uint64_t taken = 0;
  for (int i = 0; i < size; i++) {
    taken = taken << 8 | r->bytes[r->at++];
  }
  *value = taken;
  return 0;
}

static JSValue codec_read_array(CodecReader *r, uint32_t length) {
  JSContext *ctx = r->ctx;
  JSValue array = codec_check_stack(ctx, r->depth) ? JS_EXCEPTION : JS_NewArray(ctx);
  if (JS_IsException(array)) {
    return array;
  }
  r->depth++;
  for (uint32_t i = 0; i < length; i++) {
    JSValue item = codec_read(r);
    if (JS_IsException(item) || JS_SetPropertyUint32(ctx, array, i, item) < 0) {
      JS_FreeValue(ctx, array);
      return JS_EXCEPTION;
    }
  }
  r->depth--;
  return array;
}

static JSValue codec_read_map(CodecReader *r, uint32_t length) {
  JSContext *ctx = r->ctx;
  JSValue object = codec_check_stack(ctx, r->depth) ? JS_EXCEPTION : JS_NewObject(ctx);
  if (JS_IsException(object)) {
    return object;
  }
  r->depth++;
  for (uint32_t i = 0; i < length; i++) {
    JSValue key = codec_read(r);
    if (JS_IsException(key)) {
      goto fail;
    }
    JSValue value = codec_read(r);
    if (JS_IsException(value)) {
      JS_FreeValue(ctx, key);
      goto fail;
    }
    JSAtom atom = JS_ValueToAtom(ctx, key);
    JS_FreeValue(ctx, key);
    if (atom == JS_ATOM_NULL) {
      JS_FreeValue(ctx, value);
      goto fail;
    }
    int set = JS_SetProperty(ctx, object, atom, value);
    JS_FreeAtom(ctx, atom);
    if (set < 0) {
      goto fail;
    }
  }
  r->depth--;
  return object;
fail:
  JS_FreeValue(ctx, object);
  return JS_EXCEPTION;
}

static JSValue codec_read_text(CodecReader *r, size_t length) {
  if (r->length - r->at < length) {
    return JS_ThrowRangeError(r->ctx, "invalid code point");
  }
  JSValue text = codec_text(r->ctx, r->bytes, r->at, r->at + length, r->length);
  r->at += length;
  return text;
}

// An extension of a type, or bytes, for undefined.
static JSValue codec_read_ext(CodecReader *r, JSValue type, size_t length) {
  JSContext *ctx = r->ctx;
  if (r->length - r->at < length) {
    length = r->length - r->at;
  }
  JSValue args[] = {type, JS_NewArrayBufferCopy(ctx, r->bytes + r->at, length)};
  if (JS_IsException(args[1])) {
    return JS_EXCEPTION;
  }
  r->at += length;
  JSValue value = JS_Call(ctx, r->extend, JS_UNDEFINED, 2, args);
  JS_FreeValue(ctx, args[1]);
  return value;
}

static JSValue codec_read(CodecReader *r) {
  JSContext *ctx = r->ctx;
  uint64_t byte, value;
  if (codec_take(r, 1, &byte)) {
    return JS_EXCEPTION;
  }
  if (byte < 0x80) {
    return JS_NewInt32(ctx, byte);
  }
  if (byte < 0x90) {
    return codec_read_map(r, byte & 15);
  }
  if (byte < 0xa0) {
    return codec_read_array(r, byte & 15);
  }
  if (byte < 0xc0) {
    return codec_read_text(r, byte & 31);
  }
  if (byte >= 0xe0) {
    return JS_NewInt32(ctx, (int32_t)byte - 256);
  }
  switch (byte) {
  case 0xc0:
    return JS_NULL;
  case 0xc2:
    return JS_FALSE;
  case 0xc3:
    return JS_TRUE;
  case 0xc4:
  case 0xc5:
  case 0xc6:
    return codec_take(r, 1 << (byte - 0xc4), &value) ? JS_EXCEPTION : codec_read_ext(r, JS_UNDEFINED, value);
  case 0xc7:
  case 0xc8:
  case 0xc9:
  case 0xd4:
  case 0xd5:
  case 0xd6:
  case 0xd7:
  case 0xd8: {
    uint64_t type;
    if (byte >= 0xd4) {
      value = 1 << (byte - 0xd4);
    } else if (codec_take(r, 1 << (byte - 0xc7), &value)) {
      return JS_EXCEPTION;
    }
    return codec_take(r, 1, &type) ? JS_EXCEPTION : codec_read_ext(r, JS_NewInt32(ctx, type), value);
  }
  case 0xca: {
    float number;
    if (codec_take(r, 4, &value)) {
      return JS_EXCEPTION;
    }
    uint32_t bits = value;
    memcpy(&number, &bits, 4);
    return JS_NewFloat64(ctx, number);
  }
  case 0xcb: {
    double number;
    if (codec_take(r, 8, &value)) {
      return JS_EXCEPTION;
    }
    memcpy(&number, &value, 8);
    return JS_NewFloat64(ctx, number);
  }
  case 0xcc:
  case 0xcd:
  case 0xce:
    return codec_take(r, 1 << (byte - 0xcc), &value) ? JS_EXCEPTION : JS_NewInt64(ctx, value);
  case 0xcf:
    return codec_take(r, 8, &value) ? JS_EXCEPTION : JS_NewFloat64(ctx, (double)value);
  case 0xd0:
    return codec_take(r, 1, &value) ? JS_EXCEPTION : JS_NewInt32(ctx, (int8_t)value);
  case 0xd1:
    return codec_take(r, 2, &value) ? JS_EXCEPTION : JS_NewInt32(ctx, (int16_t)value);
  case 0xd2:
    return codec_take(r, 4, &value) ? JS_EXCEPTION : JS_NewInt32(ctx, (int32_t)value);
  case 0xd3:
    return codec_take(r, 8, &value) ? JS_EXCEPTION : JS_NewFloat64(ctx, (double)(int64_t)value);
  case 0xd9:
  case 0xda:
  case 0xdb:
    return codec_take(r, 1 << (byte - 0xd9), &value) ? JS_EXCEPTION : codec_read_text(r, value);
  case 0xdc:
  case 0xdd:
    return codec_take(r, 2 << (byte - 0xdc), &value) ? JS_EXCEPTION : codec_read_array(r, value);
  case 0xde:
  case 0xdf:
    return codec_take(r, 2 << (byte - 0xde), &value) ? JS_EXCEPTION : codec_read_map(r, value);
  default: {
    // Only 0xc1, which msgpack never uses.
    JSValue error = JS_NewError(ctx);
    JS_SetPropertyStr(ctx, error, "message", JS_NewString(ctx, "Invalid msgpack type: 0xc1"));
    return JS_Throw(ctx, error);
  }
  }
}

// unpack(bytes, extend): the value of the msgpack in a Uint8Array that is not empty.
static JSValue codec_unpack(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  JSValue buffer;
  CodecReader r = {.ctx = ctx, .extend = argv[1]};
  r.bytes = codec_view(ctx, argv[0], &r.length, &buffer);
  if (r.bytes == NULL) {
    return JS_EXCEPTION;
  }
  JSValue value = codec_read(&r);
  JS_FreeValue(ctx, buffer);
  return value;
}

// The natives, which scripts call by the thousands each frame. A call goes to the host as its
// arguments in one buffer, and comes back as its result in the same buffer, a tag and a value
// each, rather than through a handle for each value as quickjs-emscripten's functions do.
enum {
  NATIVE_UNDEFINED,
  NATIVE_NULL,
  NATIVE_FALSE,
  NATIVE_TRUE,
  // A double.
  NATIVE_NUMBER,
  // A length of 32 bits, and as many bytes.
  NATIVE_TEXT,
  NATIVE_BYTES,
  // A count of 32 bits, and as many values.
  NATIVE_ARRAY,
  // Two texts: the name and the message of what the native threw.
  NATIVE_ERROR,
};

// The most parameters that calls take this way, which is more than natives have.
#define NATIVE_PARAMS 31

// The values that the function of a native keeps.
enum { NATIVE_FUNCTIONS, NATIVE_OBJECTS, NATIVE_UNPACKS, NATIVE_REFERENCE, NATIVE_BINARY, NATIVE_EXTEND, NATIVE_FALLBACK, NATIVE_DATA };

static uint8_t *native_buffer;
static size_t native_room;

// The buffer of calls of natives, once it has room for `size` bytes, which keeps what it has.
uint8_t *QTS_NativeBuffer(size_t size) {
  if (size > native_room) {
    size_t room = native_room == 0 ? 1024 : native_room;
    while (room < size) {
      room *= 2;
    }
    uint8_t *bytes = realloc(native_buffer, room);
    if (bytes == NULL) {
      return NULL;
    }
    native_buffer = bytes;
    native_room = room;
  }
  return native_buffer;
}

// Has the host run a native, by the `count` arguments in the buffer, and leave its result there.
EM_JS(void, fiverunner_invoke_native, (JSContext * ctx, int id, int count), {
  Module['invokeNative'](ctx, id, count);
});

// Adds a tag and a value of `length` bytes to the `*at` bytes of the buffer.
static int native_put(size_t *at, uint8_t tag, const void *value, size_t length, int counted) {
  uint8_t *bytes = QTS_NativeBuffer(*at + 5 + length);
  if (bytes == NULL) {
    return -1;
  }
  bytes[(*at)++] = tag;
  if (counted) {
    uint32_t count = length;
    memcpy(bytes + *at, &count, 4);
    *at += 4;
  }
  if (length > 0) {
    memcpy(bytes + *at, value, length);
  }
  *at += length;
  return 0;
}

// Adds an argument that converts to its value without running scripts, or gives 1 for others.
static int native_put_value(JSContext *ctx, size_t *at, JSValueConst value) {
  if (JS_IsNumber(value)) {
    double number;
    JS_ToFloat64(ctx, &number, value);
    return native_put(at, NATIVE_NUMBER, &number, 8, 0);
  }
  if (JS_IsString(value)) {
    const char *text = JS_ToCString(ctx, value);
    if (text == NULL) {
      return -1;
    }
    // Natives take C strings, which end at the first NUL.
    int failed = native_put(at, NATIVE_TEXT, text, strlen(text), 1);
    JS_FreeCString(ctx, text);
    return failed;
  }
  if (JS_IsUndefined(value) || JS_IsNull(value)) {
    return native_put(at, JS_IsNull(value) ? NATIVE_NULL : NATIVE_UNDEFINED, NULL, 0, 0);
  }
  if (JS_IsBool(value)) {
    return native_put(at, JS_VALUE_GET_BOOL(value) ? NATIVE_TRUE : NATIVE_FALSE, NULL, 0, 0);
  }
  if (JS_GetClassID(value) == codec_buffer_class) {
    size_t length;
    const uint8_t *bytes = JS_GetArrayBuffer(ctx, &length, value);
    if (bytes == NULL) {
      JS_FreeValue(ctx, JS_GetException(ctx));
      length = 0;
    }
    return native_put(at, NATIVE_BYTES, bytes, length, 1);
  }
  return 1;
}

// The value at `*at` in the buffer, or JS_EXCEPTION for an error, which it throws.
static JSValue native_take(JSContext *ctx, size_t *at) {
  uint8_t tag = native_buffer[(*at)++];
  uint32_t length = 0;
  if (tag >= NATIVE_TEXT && tag <= NATIVE_ARRAY) {
    memcpy(&length, native_buffer + *at, 4);
    *at += 4;
  }
  switch (tag) {
  case NATIVE_NULL:
    return JS_NULL;
  case NATIVE_FALSE:
    return JS_FALSE;
  case NATIVE_TRUE:
    return JS_TRUE;
  case NATIVE_NUMBER: {
    double number;
    memcpy(&number, native_buffer + *at, 8);
    *at += 8;
    if (number >= INT32_MIN && number <= INT32_MAX && number == (int32_t)number && !(number == 0 && signbit(number))) {
      return JS_NewInt32(ctx, (int32_t)number);
    }
    return JS_NewFloat64(ctx, number);
  }
  case NATIVE_TEXT: {
    const char *text = (const char *)native_buffer + *at;
    *at += length;
    return JS_NewStringLen(ctx, text, strnlen(text, length));
  }
  case NATIVE_BYTES: {
    const uint8_t *bytes = native_buffer + *at;
    *at += length;
    return JS_NewArrayBufferCopy(ctx, bytes, length);
  }
  case NATIVE_ARRAY: {
    JSValue array = JS_NewArray(ctx);
    for (uint32_t i = 0; i < length && !JS_IsException(array); i++) {
      JSValue item = native_take(ctx, at);
      if (JS_IsException(item) || JS_SetPropertyUint32(ctx, array, i, item) < 0) {
        JS_FreeValue(ctx, array);
        return JS_EXCEPTION;
      }
    }
    return array;
  }
  case NATIVE_ERROR: {
    JSValue error = JS_NewError(ctx);
    JS_SetPropertyStr(ctx, error, "name", native_take(ctx, at));
    JS_SetPropertyStr(ctx, error, "message", native_take(ctx, at));
    return JS_Throw(ctx, error);
  }
  default:
    return JS_UNDEFINED;
  }
}

// What a native takes for an argument that is a function or an object, where it is no buffer.
static JSValue native_convert(JSContext *ctx, JSValueConst value, int function, int object, JSValue *data) {
  if (JS_IsFunction(ctx, value) && !object) {
    return function ? JS_Call(ctx, data[NATIVE_REFERENCE], JS_UNDEFINED, 1, &value) : JS_DupValue(ctx, value);
  }
  if (JS_GetClassID(value) == codec_buffer_class) {
    return JS_DupValue(ctx, value);
  }
  if (object) {
    JSValueConst args[] = {value, data[NATIVE_REFERENCE], data[NATIVE_BINARY]};
    return codec_pack(ctx, JS_UNDEFINED, 3, args);
  }
  // The bytes that typed arrays are views of, as those of buffers.
  JSValue bytes = JS_Call(ctx, data[NATIVE_BINARY], JS_UNDEFINED, 1, &value);
  return JS_IsUndefined(bytes) ? JS_DupValue(ctx, value) : bytes;
}

static JSValue native_call(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv, int id, JSValue *data) {
  int functions = JS_VALUE_GET_INT(data[NATIVE_FUNCTIONS]);
  int objects = JS_VALUE_GET_INT(data[NATIVE_OBJECTS]);
  JSValue converted[NATIVE_PARAMS];
  int count = argc < NATIVE_PARAMS ? argc : NATIVE_PARAMS;
  // Calls may leave arguments out, and objects that are left out pack as nil.
  while (count < NATIVE_PARAMS && objects >> count != 0) {
    count++;
  }
  // Scripts may run as arguments convert, and call natives, which take the buffer: they convert first.
  JSValue result = JS_UNDEFINED;
  int ready = 0;
  for (; ready < count; ready++) {
    JSValueConst value = ready < argc ? argv[ready] : JS_UNDEFINED;
    int object = objects >> ready & 1;
    converted[ready] = object || JS_IsObject(value)
                           ? native_convert(ctx, value, functions >> ready & 1, object, data)
                           : JS_DupValue(ctx, value);
    if (JS_IsException(converted[ready])) {
      result = JS_EXCEPTION;
      goto done;
    }
  }
  size_t at = 0;
  int other = argc > NATIVE_PARAMS;
  for (int i = 0; i < count && other == 0; i++) {
    other = native_put_value(ctx, &at, converted[i]);
  }
  if (other < 0) {
    result = JS_ThrowOutOfMemory(ctx);
  } else if (other > 0) {
    // Values that few natives take, such as vectors, go through handles.
    result = JS_Call(ctx, data[NATIVE_FALLBACK], JS_UNDEFINED, count, converted);
  } else {
    fiverunner_invoke_native(ctx, id, count);
    at = 0;
    result = native_take(ctx, &at);
  }
  if (JS_VALUE_GET_BOOL(data[NATIVE_UNPACKS]) && !JS_IsException(result)) {
    CodecReader r = {.ctx = ctx, .extend = data[NATIVE_EXTEND]};
    JSValue packed = result;
    r.bytes = JS_IsObject(packed) ? JS_GetArrayBuffer(ctx, &r.length, packed) : NULL;
    result = r.bytes == NULL || r.length == 0 ? JS_UNDEFINED : codec_read(&r);
    JS_FreeValue(ctx, packed);
  }
done:
  while (ready > 0) {
    JS_FreeValue(ctx, converted[--ready]);
  }
  return result;
}

// native(id, functions, objects, unpacks, reference, binary, extend, fallback): the function of a
// native, by its id, whose parameters that take functions and objects are bits, from the first.
static JSValue codec_native(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  int32_t id;
  if (JS_ToInt32(ctx, &id, argv[0])) {
    return JS_EXCEPTION;
  }
  return JS_NewCFunctionData(ctx, native_call, 0, id, NATIVE_DATA, argv + 1);
}

// How large the memory of a runtime grows before it first looks for cycles, which loading a bundle
// leaves few of. QuickJS starts at 256 KiB, and looks each time that the memory grew by half.
#define GC_START (8 << 20)

// An object with the functions of the codec, which js/citizen.js builds its own on.
JSValue *QTS_NewCodec(JSContext *ctx) {
  JS_SetGCThreshold(JS_GetRuntime(ctx), GC_START);
  JSValue codec = JS_NewObject(ctx);
  JSValue array = JS_NewArray(ctx);
  codec_object_class = JS_GetClassID(codec);
  codec_array_class = JS_GetClassID(array);
  JS_FreeValue(ctx, array);
  JSValue buffer = JS_NewArrayBufferCopy(ctx, NULL, 0);
  codec_buffer_class = JS_GetClassID(buffer);
  JS_FreeValue(ctx, buffer);
  JS_SetPropertyStr(ctx, codec, "encodeText", JS_NewCFunction(ctx, codec_encode_text, "encodeText", 1));
  JS_SetPropertyStr(ctx, codec, "decodeText", JS_NewCFunction(ctx, codec_decode_text, "decodeText", 1));
  JS_SetPropertyStr(ctx, codec, "pack", JS_NewCFunction(ctx, codec_pack, "pack", 3));
  JS_SetPropertyStr(ctx, codec, "unpack", JS_NewCFunction(ctx, codec_unpack, "unpack", 2));
  JS_SetPropertyStr(ctx, codec, "native", JS_NewCFunction(ctx, codec_native, "native", 8));
  return jsvalue_to_heap(codec);
}
