#ifndef SOUNDLOOP_VST3_ABI_H
#define SOUNDLOOP_VST3_ABI_H

#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>
#include <string.h>

#ifdef _WIN32
#define SL_EXPORT __declspec(dllexport)
#define VST3_API __stdcall
#else
#define SL_EXPORT __attribute__((visibility("default")))
#define VST3_API
#endif

typedef int32_t Tresult;
typedef uint8_t TBool;
typedef uint32_t ParamId;
typedef double ParamValue;
typedef uint64_t SpeakerArrangement;
typedef uint8_t Tuid[16];

#ifdef _WIN32
#define K_RESULT_OK ((int32_t)0)
#define K_RESULT_TRUE ((int32_t)0)
#define K_RESULT_FALSE ((int32_t)1)
#define K_NO_INTERFACE ((int32_t)0x80004002u)
#define K_INVALID_ARGUMENT ((int32_t)0x80070057u)
#define K_NOT_IMPLEMENTED ((int32_t)0x80004001u)
#define K_OUT_OF_MEMORY ((int32_t)0x8007000Eu)
#else
#define K_RESULT_OK ((int32_t)0)
#define K_RESULT_TRUE ((int32_t)0)
#define K_RESULT_FALSE ((int32_t)1)
#define K_NO_INTERFACE ((int32_t)-1)
#define K_INVALID_ARGUMENT ((int32_t)2)
#define K_NOT_IMPLEMENTED ((int32_t)3)
#define K_OUT_OF_MEMORY ((int32_t)6)
#endif

#define K_AUDIO 0
#define K_EVENT 1
#define K_INPUT 0
#define K_OUTPUT 1
#define K_MAIN 0
#define K_AUX 1
#define K_DEFAULT_ACTIVE 1u
#define K_SAMPLE32 0
#define K_SAMPLE64 1
#define K_OFFLINE 2
#define K_MANY_INSTANCES 0x7fffffff
#define K_SPEAKER_MONO (1ULL << 19)
#define K_SPEAKER_STEREO 3ULL

#define K_NOTE_ON_EVENT 0u
#define K_NOTE_OFF_EVENT 1u
#define K_DATA_EVENT 2u
#define K_POLY_PRESSURE_EVENT 3u
#define K_NOTE_EXPRESSION_VALUE_EVENT 4u

#define K_VOLUME_TYPE_ID 0u
#define K_PAN_TYPE_ID 1u
#define K_TUNING_TYPE_ID 2u
#define K_BRIGHTNESS_TYPE_ID 5u

#define K_CTRL_PITCH_BEND 129

#define K_IB_SEEK_SET 0
#define K_IB_SEEK_CUR 1
#define K_IB_SEEK_END 2

#define K_PLAYING (1u << 1)
#define K_PROJECT_TIME_MUSIC_VALID (1u << 9)
#define K_TEMPO_VALID (1u << 10)
#define K_BAR_POSITION_VALID (1u << 11)
#define K_TIME_SIG_VALID (1u << 13)
#define K_CONT_TIME_VALID (1u << 17)

#define K_CAN_AUTOMATE 1
#define K_IS_READ_ONLY (1 << 1)
#define K_IS_HIDDEN (1 << 4)

#ifdef _WIN32
#define VST3_UID(l1, l2, l3, l4) { \
    (uint8_t)((uint32_t)(l1) & 0xffu), \
    (uint8_t)(((uint32_t)(l1) >> 8) & 0xffu), \
    (uint8_t)(((uint32_t)(l1) >> 16) & 0xffu), \
    (uint8_t)(((uint32_t)(l1) >> 24) & 0xffu), \
    (uint8_t)(((uint32_t)(l2) >> 16) & 0xffu), \
    (uint8_t)(((uint32_t)(l2) >> 24) & 0xffu), \
    (uint8_t)((uint32_t)(l2) & 0xffu), \
    (uint8_t)(((uint32_t)(l2) >> 8) & 0xffu), \
    (uint8_t)(((uint32_t)(l3) >> 24) & 0xffu), \
    (uint8_t)(((uint32_t)(l3) >> 16) & 0xffu), \
    (uint8_t)(((uint32_t)(l3) >> 8) & 0xffu), \
    (uint8_t)((uint32_t)(l3) & 0xffu), \
    (uint8_t)(((uint32_t)(l4) >> 24) & 0xffu), \
    (uint8_t)(((uint32_t)(l4) >> 16) & 0xffu), \
    (uint8_t)(((uint32_t)(l4) >> 8) & 0xffu), \
    (uint8_t)((uint32_t)(l4) & 0xffu) \
}
#else
#define VST3_UID(l1, l2, l3, l4) { \
    (uint8_t)(((uint32_t)(l1) >> 24) & 0xffu), \
    (uint8_t)(((uint32_t)(l1) >> 16) & 0xffu), \
    (uint8_t)(((uint32_t)(l1) >> 8) & 0xffu), \
    (uint8_t)((uint32_t)(l1) & 0xffu), \
    (uint8_t)(((uint32_t)(l2) >> 24) & 0xffu), \
    (uint8_t)(((uint32_t)(l2) >> 16) & 0xffu), \
    (uint8_t)(((uint32_t)(l2) >> 8) & 0xffu), \
    (uint8_t)((uint32_t)(l2) & 0xffu), \
    (uint8_t)(((uint32_t)(l3) >> 24) & 0xffu), \
    (uint8_t)(((uint32_t)(l3) >> 16) & 0xffu), \
    (uint8_t)(((uint32_t)(l3) >> 8) & 0xffu), \
    (uint8_t)((uint32_t)(l3) & 0xffu), \
    (uint8_t)(((uint32_t)(l4) >> 24) & 0xffu), \
    (uint8_t)(((uint32_t)(l4) >> 16) & 0xffu), \
    (uint8_t)(((uint32_t)(l4) >> 8) & 0xffu), \
    (uint8_t)((uint32_t)(l4) & 0xffu) \
}
#endif

static const uint8_t IID_FUNKNOWN[16] = VST3_UID(0x00000000u, 0x00000000u, 0xC0000000u, 0x00000046u);
static const uint8_t IID_IBSTREAM[16] = VST3_UID(0xC3BF6EA2u, 0x30994752u, 0x9B6BF990u, 0x1EE33E9Bu);
static const uint8_t IID_IPLUGINBASE[16] = VST3_UID(0x22888DDBu, 0x156E45AEu, 0x8358B348u, 0x08190625u);
static const uint8_t IID_IPLUGINFACTORY[16] = VST3_UID(0x7A4D811Cu, 0x52114A1Fu, 0xAED9D2EEu, 0x0B43BF9Fu);
static const uint8_t IID_IPLUGINFACTORY2[16] = VST3_UID(0x0007B650u, 0xF24B4C0Bu, 0xA464EDB9u, 0xF00B2ABBu);
static const uint8_t IID_IPLUGINFACTORY3[16] = VST3_UID(0x4555A2ABu, 0xC1234E57u, 0x9B122910u, 0x36878931u);
static const uint8_t IID_ICOMPONENT[16] = VST3_UID(0xE831FF31u, 0xF2D54301u, 0x928EBBEEu, 0x25697802u);
static const uint8_t IID_IPARAMVALUEQUEUE[16] = VST3_UID(0x01263A18u, 0xED074F6Fu, 0x98C9D356u, 0x4686F9BAu);
static const uint8_t IID_IPARAMETERCHANGES[16] = VST3_UID(0xA4779663u, 0x0BB64A56u, 0xB44384A8u, 0x466FEB9Du);
static const uint8_t IID_IEVENTLIST[16] = VST3_UID(0x3A2C4214u, 0x346349FEu, 0xB2C4F397u, 0xB9695A44u);
static const uint8_t IID_IAUDIOPROCESSOR[16] = VST3_UID(0x42043F99u, 0xB7DA453Cu, 0xA569E79Du, 0x9AAEC33Du);
static const uint8_t IID_ICOMPONENTHANDLER[16] = VST3_UID(0x93A0BEA3u, 0x0BD045DBu, 0x8E890B0Cu, 0xC1E46AC6u);
static const uint8_t IID_IEDITCONTROLLER[16] = VST3_UID(0xDCD7BBE3u, 0x7742448Du, 0xA874AACCu, 0x979C759Eu);
static const uint8_t IID_IMIDIMAPPING[16] = VST3_UID(0xDF0FF9F7u, 0x49B74669u, 0xB63AB732u, 0x7ADBF5E5u);
static const uint8_t IID_IHOSTAPPLICATION[16] = VST3_UID(0x58E595CCu, 0xDB2D4969u, 0x8B6AAF8Cu, 0x36A664E5u);

static inline bool vst3_iid_eq(const char *a, const uint8_t b[16]) {
    return a != NULL && memcmp(a, b, 16) == 0;
}

static inline void vst3_write_u8_str(uint8_t *dst, size_t cap, const char *s) {
    if (!dst || cap == 0) return;
    memset(dst, 0, cap);
    if (!s) return;
    size_t n = strlen(s);
    if (n >= cap) n = cap - 1;
    memcpy(dst, s, n);
}

static inline void vst3_write_u16_utf8(uint16_t *dst, size_t cap, const char *s) {
    if (!dst || cap == 0) return;
    memset(dst, 0, cap * sizeof(uint16_t));
    if (!s) return;
    size_t out = 0;
    const unsigned char *p = (const unsigned char *)s;
    while (*p && out + 1 < cap) {
        uint32_t cp = 0;
        if (*p < 0x80u) {
            cp = *p++;
        } else if ((*p & 0xE0u) == 0xC0u && p[1]) {
            cp = ((uint32_t)(p[0] & 0x1Fu) << 6) | (uint32_t)(p[1] & 0x3Fu);
            p += 2;
        } else if ((*p & 0xF0u) == 0xE0u && p[1] && p[2]) {
            cp = ((uint32_t)(p[0] & 0x0Fu) << 12) | ((uint32_t)(p[1] & 0x3Fu) << 6) | (uint32_t)(p[2] & 0x3Fu);
            p += 3;
        } else if ((*p & 0xF8u) == 0xF0u && p[1] && p[2] && p[3]) {
            cp = ((uint32_t)(p[0] & 0x07u) << 18) | ((uint32_t)(p[1] & 0x3Fu) << 12) | ((uint32_t)(p[2] & 0x3Fu) << 6) | (uint32_t)(p[3] & 0x3Fu);
            p += 4;
        } else {
            cp = 0xFFFDu;
            p += 1;
        }
        if (cp <= 0xFFFFu) {
            dst[out++] = (uint16_t)cp;
        } else if (out + 2 < cap) {
            cp -= 0x10000u;
            dst[out++] = (uint16_t)(0xD800u + (cp >> 10));
            dst[out++] = (uint16_t)(0xDC00u + (cp & 0x3FFu));
        } else {
            break;
        }
    }
    dst[out] = 0;
}

static inline void vst3_le_put_u32(uint8_t *dst, uint32_t v) {
    dst[0] = (uint8_t)(v & 0xffu);
    dst[1] = (uint8_t)((v >> 8) & 0xffu);
    dst[2] = (uint8_t)((v >> 16) & 0xffu);
    dst[3] = (uint8_t)((v >> 24) & 0xffu);
}

static inline uint32_t vst3_le_get_u32(const uint8_t *src) {
    return (uint32_t)src[0]
        | ((uint32_t)src[1] << 8)
        | ((uint32_t)src[2] << 16)
        | ((uint32_t)src[3] << 24);
}

static inline void vst3_le_put_f64(uint8_t *dst, double v) {
    uint64_t bits = 0;
    memcpy(&bits, &v, sizeof(bits));
    for (int i = 0; i < 8; i++) dst[i] = (uint8_t)((bits >> (i * 8)) & 0xffu);
}

static inline double vst3_le_get_f64(const uint8_t *src) {
    uint64_t bits = 0;
    for (int i = 0; i < 8; i++) bits |= ((uint64_t)src[i] << (i * 8));
    double v = 0.0;
    memcpy(&v, &bits, sizeof(v));
    return v;
}

typedef struct PFactoryInfo {
    uint8_t vendor[64];
    uint8_t url[256];
    uint8_t email[128];
    int32_t flags;
} PFactoryInfo;

typedef struct PClassInfo {
    uint8_t cid[16];
    int32_t cardinality;
    uint8_t category[32];
    uint8_t name[64];
} PClassInfo;

typedef struct PClassInfo2 {
    uint8_t cid[16];
    int32_t cardinality;
    uint8_t category[32];
    uint8_t name[64];
    uint32_t class_flags;
    uint8_t sub_categories[128];
    uint8_t vendor[64];
    uint8_t version[64];
    uint8_t sdk_version[64];
} PClassInfo2;

typedef struct PClassInfoW {
    uint8_t cid[16];
    int32_t cardinality;
    uint8_t category[32];
    uint16_t name[64];
    uint32_t class_flags;
    uint8_t sub_categories[128];
    uint16_t vendor[64];
    uint16_t version[64];
    uint16_t sdk_version[64];
} PClassInfoW;

typedef struct BusInfo {
    int32_t media_type;
    int32_t direction;
    int32_t channel_count;
    uint16_t name[128];
    int32_t bus_type;
    uint32_t flags;
} BusInfo;

typedef struct RoutingInfo {
    int32_t media_type;
    int32_t bus_index;
    int32_t channel;
} RoutingInfo;

typedef struct NoteOnEvent {
    int16_t channel;
    int16_t pitch;
    float tuning;
    float velocity;
    int32_t length;
    int32_t note_id;
} NoteOnEvent;

typedef struct NoteOffEvent {
    int16_t channel;
    int16_t pitch;
    float velocity;
    int32_t note_id;
    float tuning;
} NoteOffEvent;

typedef struct PolyPressureEvent {
    int16_t channel;
    int16_t pitch;
    float pressure;
    int32_t note_id;
} PolyPressureEvent;

typedef struct NoteExpressionValueEvent {
    uint32_t type_id;
    int32_t note_id;
    double value;
} NoteExpressionValueEvent;

typedef struct DataEvent {
    uint32_t size;
    uint32_t data_type;
    const uint8_t *bytes;
} DataEvent;

typedef struct LegacyMidiCcOutEvent {
    uint8_t control_number;
    int8_t channel;
    int8_t value;
    int8_t value2;
} LegacyMidiCcOutEvent;

typedef union EventPayload {
    NoteOnEvent note_on;
    NoteOffEvent note_off;
    PolyPressureEvent poly_pressure;
    NoteExpressionValueEvent note_expression_value;
    DataEvent data;
    LegacyMidiCcOutEvent midi_cc_out;
    double align;
    uint8_t raw[24];
} EventPayload;

typedef struct Event {
    int32_t bus_index;
    int32_t sample_offset;
    double ppq_position;
    uint16_t flags;
    uint16_t event_type;
    EventPayload payload;
} Event;

typedef struct ProcessSetup {
    int32_t process_mode;
    int32_t symbolic_sample_size;
    int32_t max_samples_per_block;
    double sample_rate;
} ProcessSetup;

typedef union AudioBusBuffersPtrs {
    float **channel_buffers32;
    double **channel_buffers64;
} AudioBusBuffersPtrs;

typedef struct AudioBusBuffers {
    int32_t num_channels;
    uint64_t silence_flags;
    AudioBusBuffersPtrs ptrs;
} AudioBusBuffers;

typedef struct Chord {
    uint8_t key_note;
    uint8_t root_note;
    int16_t chord_mask;
} Chord;

typedef struct FrameRate {
    uint32_t frames_per_second;
    uint32_t flags;
} FrameRate;

typedef struct ProcessContext {
    uint32_t state;
    double sample_rate;
    int64_t project_time_samples;
    int64_t system_time;
    int64_t continous_time_samples;
    double project_time_music;
    double bar_position_music;
    double cycle_start_music;
    double cycle_end_music;
    double tempo;
    int32_t time_sig_numerator;
    int32_t time_sig_denominator;
    Chord chord;
    int32_t smpte_offset_subframes;
    FrameRate frame_rate;
    int32_t samples_to_next_clock;
} ProcessContext;

typedef struct ProcessData {
    int32_t process_mode;
    int32_t symbolic_sample_size;
    int32_t num_samples;
    int32_t num_inputs;
    int32_t num_outputs;
    AudioBusBuffers *inputs;
    AudioBusBuffers *outputs;
    void *input_parameter_changes;
    void *output_parameter_changes;
    void *input_events;
    void *output_events;
    ProcessContext *process_context;
} ProcessData;

typedef struct ParameterInfo {
    ParamId id;
    uint16_t title[128];
    uint16_t short_title[128];
    uint16_t units[128];
    int32_t step_count;
    ParamValue default_normalized_value;
    int32_t unit_id;
    int32_t flags;
} ParameterInfo;

typedef struct IBStreamVtable {
    Tresult (VST3_API *query_interface)(void *, const char *, void **);
    uint32_t (VST3_API *add_ref)(void *);
    uint32_t (VST3_API *release)(void *);
    Tresult (VST3_API *read)(void *, void *, int32_t, int32_t *);
    Tresult (VST3_API *write)(void *, void *, int32_t, int32_t *);
    Tresult (VST3_API *seek)(void *, int64_t, int32_t, int64_t *);
    Tresult (VST3_API *tell)(void *, int64_t *);
} IBStreamVtable;

typedef struct IPluginBaseVtable {
    Tresult (VST3_API *query_interface)(void *, const char *, void **);
    uint32_t (VST3_API *add_ref)(void *);
    uint32_t (VST3_API *release)(void *);
    Tresult (VST3_API *initialize)(void *, void *);
    Tresult (VST3_API *terminate)(void *);
} IPluginBaseVtable;

typedef struct IPluginFactoryVtable {
    Tresult (VST3_API *query_interface)(void *, const char *, void **);
    uint32_t (VST3_API *add_ref)(void *);
    uint32_t (VST3_API *release)(void *);
    Tresult (VST3_API *get_factory_info)(void *, PFactoryInfo *);
    int32_t (VST3_API *count_classes)(void *);
    Tresult (VST3_API *get_class_info)(void *, int32_t, PClassInfo *);
    Tresult (VST3_API *create_instance)(void *, const char *, const char *, void **);
} IPluginFactoryVtable;

typedef struct IPluginFactory2Vtable {
    Tresult (VST3_API *query_interface)(void *, const char *, void **);
    uint32_t (VST3_API *add_ref)(void *);
    uint32_t (VST3_API *release)(void *);
    Tresult (VST3_API *get_factory_info)(void *, PFactoryInfo *);
    int32_t (VST3_API *count_classes)(void *);
    Tresult (VST3_API *get_class_info)(void *, int32_t, PClassInfo *);
    Tresult (VST3_API *create_instance)(void *, const char *, const char *, void **);
    Tresult (VST3_API *get_class_info2)(void *, int32_t, PClassInfo2 *);
} IPluginFactory2Vtable;

typedef struct IPluginFactory3Vtable {
    IPluginFactory2Vtable base;
    Tresult (VST3_API *get_class_info_unicode)(void *, int32_t, PClassInfoW *);
    Tresult (VST3_API *set_host_context)(void *, void *);
} IPluginFactory3Vtable;

typedef struct IComponentVtable {
    Tresult (VST3_API *query_interface)(void *, const char *, void **);
    uint32_t (VST3_API *add_ref)(void *);
    uint32_t (VST3_API *release)(void *);
    Tresult (VST3_API *initialize)(void *, void *);
    Tresult (VST3_API *terminate)(void *);
    Tresult (VST3_API *get_controller_class_id)(void *, char *);
    Tresult (VST3_API *set_io_mode)(void *, int32_t);
    int32_t (VST3_API *get_bus_count)(void *, int32_t, int32_t);
    Tresult (VST3_API *get_bus_info)(void *, int32_t, int32_t, int32_t, BusInfo *);
    Tresult (VST3_API *get_routing_info)(void *, RoutingInfo *, RoutingInfo *);
    Tresult (VST3_API *activate_bus)(void *, int32_t, int32_t, int32_t, uint8_t);
    Tresult (VST3_API *set_active)(void *, uint8_t);
    Tresult (VST3_API *set_state)(void *, void *);
    Tresult (VST3_API *get_state)(void *, void *);
} IComponentVtable;

typedef struct IParamValueQueueVtable {
    Tresult (VST3_API *query_interface)(void *, const char *, void **);
    uint32_t (VST3_API *add_ref)(void *);
    uint32_t (VST3_API *release)(void *);
    ParamId (VST3_API *get_parameter_id)(void *);
    int32_t (VST3_API *get_point_count)(void *);
    Tresult (VST3_API *get_point)(void *, int32_t, int32_t *, ParamValue *);
    Tresult (VST3_API *add_point)(void *, int32_t, ParamValue, int32_t *);
} IParamValueQueueVtable;

typedef struct IParameterChangesVtable {
    Tresult (VST3_API *query_interface)(void *, const char *, void **);
    uint32_t (VST3_API *add_ref)(void *);
    uint32_t (VST3_API *release)(void *);
    int32_t (VST3_API *get_parameter_count)(void *);
    void *(VST3_API *get_parameter_data)(void *, int32_t);
    void *(VST3_API *add_parameter_data)(void *, const ParamId *, int32_t *);
} IParameterChangesVtable;

typedef struct IEventListVtable {
    Tresult (VST3_API *query_interface)(void *, const char *, void **);
    uint32_t (VST3_API *add_ref)(void *);
    uint32_t (VST3_API *release)(void *);
    int32_t (VST3_API *get_event_count)(void *);
    Tresult (VST3_API *get_event)(void *, int32_t, Event *);
    Tresult (VST3_API *add_event)(void *, Event *);
} IEventListVtable;

typedef struct IAudioProcessorVtable {
    Tresult (VST3_API *query_interface)(void *, const char *, void **);
    uint32_t (VST3_API *add_ref)(void *);
    uint32_t (VST3_API *release)(void *);
    Tresult (VST3_API *set_bus_arrangements)(void *, SpeakerArrangement *, int32_t, SpeakerArrangement *, int32_t);
    Tresult (VST3_API *get_bus_arrangement)(void *, int32_t, int32_t, SpeakerArrangement *);
    Tresult (VST3_API *can_process_sample_size)(void *, int32_t);
    uint32_t (VST3_API *get_latency_samples)(void *);
    Tresult (VST3_API *setup_processing)(void *, ProcessSetup *);
    Tresult (VST3_API *set_processing)(void *, uint8_t);
    Tresult (VST3_API *process)(void *, ProcessData *);
    uint32_t (VST3_API *get_tail_samples)(void *);
} IAudioProcessorVtable;

typedef struct IComponentHandlerVtable {
    Tresult (VST3_API *query_interface)(void *, const char *, void **);
    uint32_t (VST3_API *add_ref)(void *);
    uint32_t (VST3_API *release)(void *);
    Tresult (VST3_API *begin_edit)(void *, ParamId);
    Tresult (VST3_API *perform_edit)(void *, ParamId, ParamValue);
    Tresult (VST3_API *end_edit)(void *, ParamId);
    Tresult (VST3_API *restart_component)(void *, int32_t);
} IComponentHandlerVtable;

typedef struct IEditControllerVtable {
    Tresult (VST3_API *query_interface)(void *, const char *, void **);
    uint32_t (VST3_API *add_ref)(void *);
    uint32_t (VST3_API *release)(void *);
    Tresult (VST3_API *initialize)(void *, void *);
    Tresult (VST3_API *terminate)(void *);
    Tresult (VST3_API *set_component_state)(void *, void *);
    Tresult (VST3_API *set_state)(void *, void *);
    Tresult (VST3_API *get_state)(void *, void *);
    int32_t (VST3_API *get_parameter_count)(void *);
    Tresult (VST3_API *get_parameter_info)(void *, int32_t, ParameterInfo *);
    Tresult (VST3_API *get_param_string_by_value)(void *, ParamId, ParamValue, uint16_t *);
    Tresult (VST3_API *get_param_value_by_string)(void *, ParamId, uint16_t *, ParamValue *);
    ParamValue (VST3_API *normalized_param_to_plain)(void *, ParamId, ParamValue);
    ParamValue (VST3_API *plain_param_to_normalized)(void *, ParamId, ParamValue);
    ParamValue (VST3_API *get_param_normalized)(void *, ParamId);
    Tresult (VST3_API *set_param_normalized)(void *, ParamId, ParamValue);
    Tresult (VST3_API *set_component_handler)(void *, void *);
    void *(VST3_API *create_view)(void *, const char *);
} IEditControllerVtable;

typedef struct IMidiMappingVtable {
    Tresult (VST3_API *query_interface)(void *, const char *, void **);
    uint32_t (VST3_API *add_ref)(void *);
    uint32_t (VST3_API *release)(void *);
    Tresult (VST3_API *get_midi_controller_assignment)(void *, int32_t, int16_t, int16_t, ParamId *);
} IMidiMappingVtable;

typedef struct IHostApplicationVtable {
    Tresult (VST3_API *query_interface)(void *, const char *, void **);
    uint32_t (VST3_API *add_ref)(void *);
    uint32_t (VST3_API *release)(void *);
    Tresult (VST3_API *get_name)(void *, uint16_t *);
    Tresult (VST3_API *create_instance)(void *, char *, char *, void **);
} IHostApplicationVtable;

_Static_assert(sizeof(PFactoryInfo) == 452, "PFactoryInfo size");
_Static_assert(sizeof(PClassInfo) == 116, "PClassInfo size");
_Static_assert(sizeof(PClassInfo2) == 440, "PClassInfo2 size");
_Static_assert(sizeof(PClassInfoW) == 696, "PClassInfoW size");
_Static_assert(sizeof(BusInfo) == 276, "BusInfo size");
_Static_assert(sizeof(Event) == 48, "Event size");
_Static_assert(sizeof(ProcessSetup) == 24, "ProcessSetup size");
_Static_assert(sizeof(AudioBusBuffers) == 24, "AudioBusBuffers size");
_Static_assert(sizeof(ProcessContext) == 112, "ProcessContext size");
_Static_assert(sizeof(ProcessData) == 80, "ProcessData size");
_Static_assert(sizeof(ParameterInfo) == 792, "ParameterInfo size");

#endif
