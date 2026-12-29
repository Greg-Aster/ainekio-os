/* Node-API adapter for the same streaming state used on the P4 and by ctypes. */
#include <node_api.h>
#include <stdlib.h>
#include "ainekio/kiolec.h"

static void release(napi_env env, void *data, void *hint)
{
    (void)env;
    (void)hint;
    free(data);
}

static void number(napi_env env, napi_value obj, const char *name, int32_t n)
{
    napi_value value;
    napi_create_int32(env, n, &value);
    napi_set_named_property(env, obj, name, value);
}

static napi_value open_packet(napi_env env, napi_callback_info info)
{
    napi_value args[2], state, result, frames;
    size_t argc = 2, size;
    void *bytes;
    napi_get_cb_info(env, info, &argc, args, NULL, NULL);
    if (!argc || napi_get_buffer_info(env, args[0], &bytes, &size) != napi_ok) {
        napi_throw_type_error(env, NULL, "Expected a KLC2 buffer");
        return NULL;
    }
    ainekio_kiolec_synth_t *s = malloc(sizeof(*s));
    if (!s || ainekio_kiolec_synth_init(s, bytes, size) != AINEKIO_KIOLEC_OK ||
        napi_create_external(env, s, release, NULL, &state) != napi_ok) {
        free(s);
        napi_throw_error(env, NULL, "Cannot initialize KLC2 synth");
        return NULL;
    }
    if (argc == 2) {
        char face[64];
        size_t n;
        if (napi_get_value_string_utf8(env, args[1], face, sizeof face, &n) == napi_ok)
            ainekio_kiolec_synth_face(s, face);
    }
    napi_create_object(env, &result);
    napi_set_named_property(env, result, "state", state);
    napi_create_array_with_length(env, s->syllable_count, &frames);
    int32_t ms = 0;
    for (unsigned i = 0; i < s->syllable_count; i++) {
        const ainekio_kiolec_syllable_t *f = &s->syllables[i];
        napi_value row;
        napi_create_object(env, &row);
        number(env, row, "pitchDegree", f->pitch_degree);
        number(env, row, "formant", f->formant);
        number(env, row, "cell", f->cell);
        number(env, row, "flags", f->flags);
        number(env, row, "ms", f->ms);
        number(env, row, "bend", f->bend);
        number(env, row, "pause", f->pause);
        napi_set_element(env, frames, i, row);
        ms += f->ms + f->pause;
    }
    napi_set_named_property(env, result, "syllables", frames);
    number(env, result, "durationMs", ms);
    return result;
}

static napi_value render(napi_env env, napi_callback_info info)
{
    napi_value args[2], result;
    size_t argc = 2, length;
    void *state, *samples;
    napi_typedarray_type type;
    napi_get_cb_info(env, info, &argc, args, NULL, NULL);
    if (argc != 2 || napi_get_value_external(env, args[0], &state) != napi_ok ||
        napi_get_typedarray_info(env, args[1], &type, &length, &samples, NULL, NULL) != napi_ok ||
        type != napi_int16_array) {
        napi_throw_type_error(env, NULL, "Expected KLC2 state and Int16Array");
        return NULL;
    }
    napi_create_uint32(env, ainekio_kiolec_synth_render(state, samples, length), &result);
    return result;
}

NAPI_MODULE_INIT()
{
    const napi_property_descriptor methods[] = {
        {.utf8name = "open", .method = open_packet},
        {.utf8name = "render", .method = render},
    };
    napi_define_properties(env, exports, 2, methods);
    return exports;
}
