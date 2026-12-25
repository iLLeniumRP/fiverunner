// QuickJS, with what native/quickjs.c needs of its internals.

#include "vendor/quickjs-emscripten/vendor/quickjs/quickjs.c"

// Reads each variable that a global script declares with `var` from the global object before the
// script declares it. FiveRunner loads the natives as scripts first name them, from the prototype
// of the global object, where the undefined value of a new variable would hide them: FiveM has
// them on the global object itself, whose properties keep their values as scripts declare them.
int fiverunner_read_globals(JSContext *ctx, JSValueConst script) {
  if (JS_VALUE_GET_TAG(script) != JS_TAG_FUNCTION_BYTECODE) {
    return 0;
  }
  JSFunctionBytecode *b = JS_VALUE_GET_PTR(script);
  for (int i = 0; i < b->closure_var_count; i++) {
    JSClosureVar *cv = &b->closure_var[i];
    if (cv->closure_type != JS_CLOSURE_GLOBAL_DECL || cv->is_lexical ||
        cv->var_kind == JS_VAR_GLOBAL_FUNCTION_DECL) {
      continue;
    }
    JSValue value = JS_GetProperty(ctx, ctx->global_obj, cv->var_name);
    if (JS_IsException(value)) {
      return -1;
    }
    JS_FreeValue(ctx, value);
  }
  return 0;
}
