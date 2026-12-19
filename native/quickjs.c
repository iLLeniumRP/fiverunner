// quickjs-emscripten's interface, with the bytecode of scripts: FiveRunner compiles each script
// of JavaScript once and runs its bytecode in every runtime that loads it, since QuickJS takes
// longer to parse the bundles of resources than to run them.
#include "interface.c"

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
  return jsvalue_to_heap(JS_EvalFunction(ctx, fun));
}
