#ifndef SOUNDLOOP_CLAP_ABI_H
#define SOUNDLOOP_CLAP_ABI_H

#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#define SL_EXPORT __declspec(dllexport)
#else
#define SL_EXPORT __attribute__((visibility("default")))
#endif

#define CLAP_VERSION_MAJOR 1u
#define CLAP_VERSION_MINOR 2u
#define CLAP_VERSION_REVISION 6u

typedef struct ClapVersion {
    uint32_t major;
    uint32_t minor;
    uint32_t revision;
} ClapVersion;

#define CLAP_VERSION_INIT { CLAP_VERSION_MAJOR, CLAP_VERSION_MINOR, CLAP_VERSION_REVISION }

typedef uint32_t clap_id;
#define CLAP_INVALID_ID UINT32_MAX
typedef int64_t clap_beattime;
typedef int64_t clap_sectime;
#define CLAP_BEATTIME_FACTOR ((int64_t)1 << 31)
#define CLAP_SECTIME_FACTOR ((int64_t)1 << 31)

#define CLAP_NAME_SIZE 256u
#define CLAP_PATH_SIZE 1024u
#define CLAP_CORE_EVENT_SPACE_ID 0u

#define CLAP_PLUGIN_FACTORY_ID "clap.plugin-factory"
#define CLAP_PRESET_DISCOVERY_FACTORY_ID "clap.preset-discovery-factory/2"

#define CLAP_EXT_PARAMS "clap.params"
#define CLAP_EXT_STATE "clap.state"
#define CLAP_EXT_LATENCY "clap.latency"
#define CLAP_EXT_AUDIO_PORTS "clap.audio-ports"
#define CLAP_EXT_NOTE_PORTS "clap.note-ports"
#define CLAP_EXT_TAIL "clap.tail"
#define CLAP_EXT_GUI "clap.gui"
#define CLAP_EXT_PRESET_LOAD "clap.preset-load/2"

#define CLAP_FEATURE_INSTRUMENT "instrument"
#define CLAP_FEATURE_AUDIO_EFFECT "audio-effect"
#define CLAP_FEATURE_UTILITY "utility"
#define CLAP_FEATURE_SYNTHESIZER "synthesizer"

#define CLAP_PORT_MONO "mono"
#define CLAP_PORT_STEREO "stereo"
#define CLAP_AUDIO_PORT_IS_MAIN (1u << 0)

#define CLAP_PARAM_IS_STEPPED (1u << 0)
#define CLAP_PARAM_IS_HIDDEN (1u << 2)
#define CLAP_PARAM_IS_READONLY (1u << 3)
#define CLAP_PARAM_IS_AUTOMATABLE (1u << 5)

#define CLAP_NOTE_DIALECT_CLAP (1u << 0)
#define CLAP_NOTE_DIALECT_MIDI (1u << 1)

#define CLAP_EVENT_NOTE_ON 0u
#define CLAP_EVENT_NOTE_OFF 1u
#define CLAP_EVENT_NOTE_CHOKE 2u
#define CLAP_EVENT_NOTE_END 3u
#define CLAP_EVENT_NOTE_EXPRESSION 4u
#define CLAP_EVENT_PARAM_VALUE 5u
#define CLAP_EVENT_PARAM_MOD 6u
#define CLAP_EVENT_TRANSPORT 9u
#define CLAP_EVENT_MIDI 10u

#define CLAP_NOTE_EXPRESSION_VOLUME 0
#define CLAP_NOTE_EXPRESSION_PAN 1
#define CLAP_NOTE_EXPRESSION_TUNING 2
#define CLAP_NOTE_EXPRESSION_BRIGHTNESS 5
#define CLAP_NOTE_EXPRESSION_PRESSURE 6

#define CLAP_TRANSPORT_HAS_TEMPO (1u << 0)
#define CLAP_TRANSPORT_HAS_BEATS_TIMELINE (1u << 1)
#define CLAP_TRANSPORT_HAS_SECONDS_TIMELINE (1u << 2)
#define CLAP_TRANSPORT_HAS_TIME_SIGNATURE (1u << 3)
#define CLAP_TRANSPORT_IS_PLAYING (1u << 4)

#define CLAP_PROCESS_ERROR 0
#define CLAP_PROCESS_CONTINUE 1

#define CLAP_PRESET_DISCOVERY_LOCATION_FILE 0u
#define CLAP_PRESET_DISCOVERY_LOCATION_PLUGIN 1u
#define CLAP_PRESET_DISCOVERY_IS_FACTORY_CONTENT (1u << 0)

typedef struct ClapEventHeader {
    uint32_t size;
    uint32_t time;
    uint16_t space_id;
    uint16_t kind;
    uint32_t flags;
} ClapEventHeader;

typedef struct ClapEventNote {
    ClapEventHeader header;
    int32_t note_id;
    int16_t port_index;
    int16_t channel;
    int16_t key;
    double velocity;
} ClapEventNote;

typedef struct ClapEventNoteExpression {
    ClapEventHeader header;
    int32_t expression_id;
    int32_t note_id;
    int16_t port_index;
    int16_t channel;
    int16_t key;
    double value;
} ClapEventNoteExpression;

typedef struct ClapEventParamValue {
    ClapEventHeader header;
    clap_id param_id;
    void *cookie;
    int32_t note_id;
    int16_t port_index;
    int16_t channel;
    int16_t key;
    double value;
} ClapEventParamValue;

typedef struct ClapEventMidi {
    ClapEventHeader header;
    uint16_t port_index;
    uint8_t data[3];
} ClapEventMidi;

typedef union ClapEvent {
    ClapEventHeader hdr;
    ClapEventNote note;
    ClapEventParamValue param;
    ClapEventMidi midi;
    ClapEventNoteExpression expr;
} ClapEvent;

typedef struct ClapEventTransport {
    ClapEventHeader header;
    uint32_t flags;
    clap_beattime song_pos_beats;
    clap_sectime song_pos_seconds;
    double tempo;
    double tempo_inc;
    clap_beattime loop_start_beats;
    clap_beattime loop_end_beats;
    clap_sectime loop_start_seconds;
    clap_sectime loop_end_seconds;
    clap_beattime bar_start;
    int32_t bar_number;
    uint16_t tsig_num;
    uint16_t tsig_denom;
} ClapEventTransport;

typedef struct ClapInputEvents ClapInputEvents;
struct ClapInputEvents {
    void *ctx;
    uint32_t (*size)(const ClapInputEvents *list);
    const ClapEventHeader *(*get)(const ClapInputEvents *list, uint32_t index);
};

typedef struct ClapOutputEvents ClapOutputEvents;
struct ClapOutputEvents {
    void *ctx;
    uint8_t (*try_push)(const ClapOutputEvents *list, const ClapEventHeader *event);
};

typedef struct ClapAudioBuffer {
    float **data32;
    double **data64;
    uint32_t channel_count;
    uint32_t latency;
    uint64_t constant_mask;
} ClapAudioBuffer;

typedef struct ClapProcess {
    int64_t steady_time;
    uint32_t frames_count;
    const ClapEventTransport *transport;
    const ClapAudioBuffer *audio_inputs;
    ClapAudioBuffer *audio_outputs;
    uint32_t audio_inputs_count;
    uint32_t audio_outputs_count;
    const ClapInputEvents *in_events;
    const ClapOutputEvents *out_events;
} ClapProcess;

typedef int32_t ClapProcessStatus;

typedef struct ClapPluginEntry {
    ClapVersion clap_version;
    uint8_t (*init)(const char *plugin_path);
    void (*deinit)(void);
    const void *(*get_factory)(const char *factory_id);
} ClapPluginEntry;

typedef struct ClapPluginDescriptor {
    ClapVersion clap_version;
    const char *id;
    const char *name;
    const char *vendor;
    const char *url;
    const char *manual_url;
    const char *support_url;
    const char *version;
    const char *description;
    const char *const *features;
} ClapPluginDescriptor;

typedef struct ClapPlugin ClapPlugin;
struct ClapPlugin {
    const ClapPluginDescriptor *desc;
    void *plugin_data;
    uint8_t (*init)(const ClapPlugin *plugin);
    void (*destroy)(const ClapPlugin *plugin);
    uint8_t (*activate)(const ClapPlugin *plugin, double sample_rate, uint32_t min_frames_count, uint32_t max_frames_count);
    void (*deactivate)(const ClapPlugin *plugin);
    uint8_t (*start_processing)(const ClapPlugin *plugin);
    void (*stop_processing)(const ClapPlugin *plugin);
    void (*reset)(const ClapPlugin *plugin);
    ClapProcessStatus (*process)(const ClapPlugin *plugin, const ClapProcess *process);
    const void *(*get_extension)(const ClapPlugin *plugin, const char *id);
    void (*on_main_thread)(const ClapPlugin *plugin);
};

typedef struct ClapHost ClapHost;
struct ClapHost {
    ClapVersion clap_version;
    void *host_data;
    const char *name;
    const char *vendor;
    const char *url;
    const char *version;
    const void *(*get_extension)(const ClapHost *host, const char *extension_id);
    void (*request_restart)(const ClapHost *host);
    void (*request_process)(const ClapHost *host);
    void (*request_callback)(const ClapHost *host);
};

typedef struct ClapPluginFactory ClapPluginFactory;
struct ClapPluginFactory {
    uint32_t (*get_plugin_count)(const ClapPluginFactory *factory);
    const ClapPluginDescriptor *(*get_plugin_descriptor)(const ClapPluginFactory *factory, uint32_t index);
    const ClapPlugin *(*create_plugin)(const ClapPluginFactory *factory, const ClapHost *host, const char *plugin_id);
};

typedef struct ClapParamInfo {
    clap_id id;
    uint32_t flags;
    void *cookie;
    char name[CLAP_NAME_SIZE];
    char module[CLAP_PATH_SIZE];
    double min_value;
    double max_value;
    double default_value;
} ClapParamInfo;

typedef struct ClapPluginParams {
    uint32_t (*count)(const ClapPlugin *plugin);
    uint8_t (*get_info)(const ClapPlugin *plugin, uint32_t param_index, ClapParamInfo *param_info);
    uint8_t (*get_value)(const ClapPlugin *plugin, clap_id param_id, double *out_value);
    uint8_t (*value_to_text)(const ClapPlugin *plugin, clap_id param_id, double value, char *out_buffer, uint32_t out_buffer_capacity);
    uint8_t (*text_to_value)(const ClapPlugin *plugin, clap_id param_id, const char *param_value_text, double *out_value);
    void (*flush)(const ClapPlugin *plugin, const ClapInputEvents *in_events, const ClapOutputEvents *out_events);
} ClapPluginParams;

typedef struct ClapIStream ClapIStream;
struct ClapIStream {
    void *ctx;
    int64_t (*read)(const ClapIStream *stream, void *buffer, uint64_t size);
};

typedef struct ClapOStream ClapOStream;
struct ClapOStream {
    void *ctx;
    int64_t (*write)(const ClapOStream *stream, const void *buffer, uint64_t size);
};

typedef struct ClapPluginState {
    uint8_t (*save)(const ClapPlugin *plugin, const ClapOStream *stream);
    uint8_t (*load)(const ClapPlugin *plugin, const ClapIStream *stream);
} ClapPluginState;

typedef struct ClapPluginLatency {
    uint32_t (*get)(const ClapPlugin *plugin);
} ClapPluginLatency;

typedef struct ClapPluginTail {
    uint32_t (*get)(const ClapPlugin *plugin);
} ClapPluginTail;

typedef struct ClapAudioPortInfo {
    clap_id id;
    char name[CLAP_NAME_SIZE];
    uint32_t flags;
    uint32_t channel_count;
    const char *port_type;
    clap_id in_place_pair;
} ClapAudioPortInfo;

typedef struct ClapPluginAudioPorts {
    uint32_t (*count)(const ClapPlugin *plugin, uint8_t is_input);
    uint8_t (*get)(const ClapPlugin *plugin, uint32_t index, uint8_t is_input, ClapAudioPortInfo *info);
} ClapPluginAudioPorts;

typedef struct ClapNotePortInfo {
    clap_id id;
    uint32_t supported_dialects;
    uint32_t preferred_dialect;
    char name[CLAP_NAME_SIZE];
} ClapNotePortInfo;

typedef struct ClapPluginNotePorts {
    uint32_t (*count)(const ClapPlugin *plugin, uint8_t is_input);
    uint8_t (*get)(const ClapPlugin *plugin, uint32_t index, uint8_t is_input, ClapNotePortInfo *info);
} ClapPluginNotePorts;

typedef struct ClapPluginPresetLoad {
    uint8_t (*from_location)(const ClapPlugin *plugin, uint32_t location_kind, const char *location, const char *load_key);
} ClapPluginPresetLoad;

typedef struct ClapUniversalPluginId {
    const char *abi;
    const char *id;
} ClapUniversalPluginId;

typedef struct ClapPresetDiscoveryFiletype {
    const char *name;
    const char *description;
    const char *file_extension;
} ClapPresetDiscoveryFiletype;

typedef struct ClapPresetDiscoveryLocation {
    uint32_t flags;
    const char *name;
    uint32_t kind;
    const char *location;
} ClapPresetDiscoveryLocation;

typedef struct ClapPresetDiscoverySoundpack {
    uint32_t flags;
    const char *id;
    const char *name;
    const char *description;
    const char *homepage_url;
    const char *vendor;
    const char *image_path;
    uint64_t release_timestamp;
} ClapPresetDiscoverySoundpack;

typedef struct ClapPresetDiscoveryMetadataReceiver ClapPresetDiscoveryMetadataReceiver;
struct ClapPresetDiscoveryMetadataReceiver {
    void *receiver_data;
    void (*on_error)(const ClapPresetDiscoveryMetadataReceiver *receiver, int32_t os_error, const char *error_message);
    uint8_t (*begin_preset)(const ClapPresetDiscoveryMetadataReceiver *receiver, const char *name, const char *load_key);
    void (*add_plugin_id)(const ClapPresetDiscoveryMetadataReceiver *receiver, const ClapUniversalPluginId *plugin_id);
    void (*set_soundpack_id)(const ClapPresetDiscoveryMetadataReceiver *receiver, const char *soundpack_id);
    void (*set_flags)(const ClapPresetDiscoveryMetadataReceiver *receiver, uint32_t flags);
    void (*add_creator)(const ClapPresetDiscoveryMetadataReceiver *receiver, const char *creator);
    void (*set_description)(const ClapPresetDiscoveryMetadataReceiver *receiver, const char *description);
    void (*set_timestamps)(const ClapPresetDiscoveryMetadataReceiver *receiver, uint64_t creation_time, uint64_t modification_time);
    void (*add_feature)(const ClapPresetDiscoveryMetadataReceiver *receiver, const char *feature);
    void (*add_extra_info)(const ClapPresetDiscoveryMetadataReceiver *receiver, const char *key, const char *value);
};

typedef struct ClapPresetDiscoveryProviderDescriptor {
    ClapVersion clap_version;
    const char *id;
    const char *name;
    const char *vendor;
} ClapPresetDiscoveryProviderDescriptor;

typedef struct ClapPresetDiscoveryIndexer ClapPresetDiscoveryIndexer;
struct ClapPresetDiscoveryIndexer {
    ClapVersion clap_version;
    const char *name;
    const char *vendor;
    const char *url;
    const char *version;
    void *indexer_data;
    uint8_t (*declare_filetype)(const ClapPresetDiscoveryIndexer *indexer, const ClapPresetDiscoveryFiletype *filetype);
    uint8_t (*declare_location)(const ClapPresetDiscoveryIndexer *indexer, const ClapPresetDiscoveryLocation *location);
    uint8_t (*declare_soundpack)(const ClapPresetDiscoveryIndexer *indexer, const ClapPresetDiscoverySoundpack *soundpack);
    const void *(*get_extension)(const void *indexer, const char *extension_id);
};

typedef struct ClapPresetDiscoveryProvider ClapPresetDiscoveryProvider;
struct ClapPresetDiscoveryProvider {
    const ClapPresetDiscoveryProviderDescriptor *desc;
    void *provider_data;
    uint8_t (*init)(const ClapPresetDiscoveryProvider *provider);
    void (*destroy)(const ClapPresetDiscoveryProvider *provider);
    uint8_t (*get_metadata)(const ClapPresetDiscoveryProvider *provider, uint32_t location_kind, const char *location, const ClapPresetDiscoveryMetadataReceiver *metadata_receiver);
    const void *(*get_extension)(const ClapPresetDiscoveryProvider *provider, const char *extension_id);
};

typedef struct ClapPresetDiscoveryFactory ClapPresetDiscoveryFactory;
struct ClapPresetDiscoveryFactory {
    uint32_t (*count)(const ClapPresetDiscoveryFactory *factory);
    const ClapPresetDiscoveryProviderDescriptor *(*get_descriptor)(const ClapPresetDiscoveryFactory *factory, uint32_t index);
    const ClapPresetDiscoveryProvider *(*create)(const ClapPresetDiscoveryFactory *factory, const ClapPresetDiscoveryIndexer *indexer, const char *provider_id);
};

static inline void sl_write_cstr(char *dst, size_t cap, const char *s) {
    if (!dst || cap == 0) return;
    if (!s) {
        dst[0] = '\0';
        return;
    }
    size_t n = strlen(s);
    if (n >= cap) n = cap - 1;
    memcpy(dst, s, n);
    dst[n] = '\0';
}

static inline bool sl_parse_double_prefix(const char *s, double *out) {
    if (!s || !out) return false;
    char *end = NULL;
    double v = strtod(s, &end);
    if (end == s) return false;
    *out = v;
    return true;
}

static inline bool sl_stream_write_all(const ClapOStream *s, const void *data, size_t len) {
    if (!s || !s->write) return false;
    int64_t r = s->write(s, data, (uint64_t)len);
    return r == (int64_t)len;
}

static inline bool sl_stream_read_exact(const ClapIStream *s, void *data, size_t len) {
    if (!s || !s->read) return false;
    int64_t r = s->read(s, data, (uint64_t)len);
    return r == (int64_t)len;
}

static inline bool sl_c_id_eq(const char *ptr, const char *expected) {
    return ptr != NULL && expected != NULL && strcmp(ptr, expected) == 0;
}

static inline void sl_le_put_u32(uint8_t *dst, uint32_t v) {
    dst[0] = (uint8_t)(v & 0xffu);
    dst[1] = (uint8_t)((v >> 8) & 0xffu);
    dst[2] = (uint8_t)((v >> 16) & 0xffu);
    dst[3] = (uint8_t)((v >> 24) & 0xffu);
}

static inline uint32_t sl_le_get_u32(const uint8_t *src) {
    return (uint32_t)src[0]
        | ((uint32_t)src[1] << 8)
        | ((uint32_t)src[2] << 16)
        | ((uint32_t)src[3] << 24);
}

static inline void sl_le_put_u64(uint8_t *dst, uint64_t v) {
    for (int i = 0; i < 8; i++) dst[i] = (uint8_t)((v >> (i * 8)) & 0xffu);
}

static inline uint64_t sl_le_get_u64(const uint8_t *src) {
    uint64_t v = 0;
    for (int i = 0; i < 8; i++) v |= ((uint64_t)src[i] << (i * 8));
    return v;
}

static inline void sl_le_put_f64(uint8_t *dst, double v) {
    uint64_t bits = 0;
    memcpy(&bits, &v, sizeof(bits));
    sl_le_put_u64(dst, bits);
}

static inline double sl_le_get_f64(const uint8_t *src) {
    uint64_t bits = sl_le_get_u64(src);
    double v = 0.0;
    memcpy(&v, &bits, sizeof(v));
    return v;
}

_Static_assert(sizeof(ClapVersion) == 12, "ClapVersion size");
_Static_assert(sizeof(ClapEventHeader) == 16, "ClapEventHeader size");
_Static_assert(sizeof(ClapEventNote) == 40, "ClapEventNote size");
_Static_assert(sizeof(ClapEventParamValue) == 56, "ClapEventParamValue size");
_Static_assert(sizeof(ClapEventNoteExpression) == 40, "ClapEventNoteExpression size");
_Static_assert(sizeof(ClapEventMidi) == 24, "ClapEventMidi size");
_Static_assert(sizeof(ClapEvent) == 56, "ClapEvent size");
_Static_assert(sizeof(ClapEventTransport) == 104, "ClapEventTransport size");
_Static_assert(sizeof(ClapProcess) == 64, "ClapProcess size");
_Static_assert(sizeof(ClapAudioBuffer) == 32, "ClapAudioBuffer size");
_Static_assert(sizeof(ClapParamInfo) == 1320, "ClapParamInfo size");
_Static_assert(sizeof(ClapAudioPortInfo) == 288, "ClapAudioPortInfo size");
_Static_assert(sizeof(ClapNotePortInfo) == 268, "ClapNotePortInfo size");
_Static_assert(sizeof(ClapPluginDescriptor) == 88, "ClapPluginDescriptor size");
_Static_assert(sizeof(ClapPlugin) == 96, "ClapPlugin size");
_Static_assert(sizeof(ClapPluginEntry) == 40, "ClapPluginEntry size");
_Static_assert(sizeof(ClapHost) == 88, "ClapHost size");
_Static_assert(sizeof(ClapPresetDiscoveryLocation) == 32, "ClapPresetDiscoveryLocation size");
_Static_assert(sizeof(ClapPresetDiscoveryIndexer) == 88, "ClapPresetDiscoveryIndexer size");
_Static_assert(sizeof(ClapPresetDiscoveryMetadataReceiver) == 88, "ClapPresetDiscoveryMetadataReceiver size");

#endif
