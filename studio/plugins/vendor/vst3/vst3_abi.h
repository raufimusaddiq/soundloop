/* vst3_abi.h — clean-room, MIT-licensed subset of the VST3 binary ABI.
 *
 * Declares only the COM-style interfaces Soundloop's out-of-process host
 * (host/vst3-host.cpp) and its test plugins need. Method order, argument types
 * and interface IDs follow the published VST3 binary interface layout, so
 * real .vst3 modules can be loaded through GetPluginFactory (+ InitDll/ExitDll
 * on Windows, ModuleEntry/ModuleExit on Linux). No Steinberg source is used.
 * 64-bit targets only (natural struct alignment).
 */
#ifndef SOUNDLOOP_VST3_ABI_H
#define SOUNDLOOP_VST3_ABI_H

#include <stdint.h>
#include <string.h>

#ifdef _WIN32
#define VST3_CALL __stdcall /* ignored on x64 */
#define VST3_EXPORT extern "C" __declspec(dllexport)
#else
#define VST3_CALL
#define VST3_EXPORT extern "C" __attribute__((visibility("default")))
#endif

namespace vst3 {

typedef int32_t tresult;
typedef uint8_t TBool;
typedef char16_t TChar;
typedef TChar String128[128];
typedef const char *FIDString;
typedef char TUID[16];
typedef uint32_t ParamID;
typedef double ParamValue;
typedef int32_t UnitID;
typedef uint64_t SpeakerArrangement;

#ifdef _WIN32
enum : tresult { kResultOk = 0, kResultTrue = kResultOk, kResultFalse = 1,
                 kNoInterface = (tresult)0x80004002, kInvalidArgument = (tresult)0x80070057,
                 kNotImplemented = (tresult)0x80004001, kInternalError = (tresult)0x80004005,
                 kNotInitialized = (tresult)0x8000FFFF, kOutOfMemory = (tresult)0x8007000E };
#else
enum : tresult { kResultOk = 0, kResultTrue = kResultOk, kResultFalse = 1, kNoInterface = -1,
                 kInvalidArgument = 2, kNotImplemented = 3, kInternalError = 4,
                 kNotInitialized = 5, kOutOfMemory = 6 };
#endif

/* Interface ids are four 32-bit words; Windows uses the COM GUID byte order
 * (first word and two halves of the second word little-endian), others plain
 * big-endian. */
#ifdef _WIN32
#define VST3_UID(l1, l2, l3, l4)                                                              \
  { (char)(l1), (char)((l1) >> 8), (char)((l1) >> 16), (char)((l1) >> 24),                    \
    (char)((l2) >> 16), (char)((l2) >> 24), (char)(l2), (char)((l2) >> 8),                    \
    (char)((l3) >> 24), (char)((l3) >> 16), (char)((l3) >> 8), (char)(l3),                    \
    (char)((l4) >> 24), (char)((l4) >> 16), (char)((l4) >> 8), (char)(l4) }
#else
#define VST3_UID(l1, l2, l3, l4)                                                              \
  { (char)((l1) >> 24), (char)((l1) >> 16), (char)((l1) >> 8), (char)(l1),                    \
    (char)((l2) >> 24), (char)((l2) >> 16), (char)((l2) >> 8), (char)(l2),                    \
    (char)((l3) >> 24), (char)((l3) >> 16), (char)((l3) >> 8), (char)(l3),                    \
    (char)((l4) >> 24), (char)((l4) >> 16), (char)((l4) >> 8), (char)(l4) }
#endif
#define VST3_IID(l1, l2, l3, l4) \
  static const char *iid() { static const char v[16] = VST3_UID(l1, l2, l3, l4); return v; }

static inline bool iidEq(const char *a, const char *b) { return memcmp(a, b, 16) == 0; }

struct FUnknown {
  virtual tresult VST3_CALL queryInterface(const char *iid, void **obj) = 0;
  virtual uint32_t VST3_CALL addRef() = 0;
  virtual uint32_t VST3_CALL release() = 0;
  VST3_IID(0x00000000u, 0x00000000u, 0xC0000000u, 0x00000046u)
};

struct IBStream : FUnknown {
  virtual tresult VST3_CALL read(void *buffer, int32_t numBytes, int32_t *numBytesRead) = 0;
  virtual tresult VST3_CALL write(void *buffer, int32_t numBytes, int32_t *numBytesWritten) = 0;
  virtual tresult VST3_CALL seek(int64_t pos, int32_t mode, int64_t *result) = 0;
  virtual tresult VST3_CALL tell(int64_t *pos) = 0;
  VST3_IID(0xC3BF6EA2u, 0x30994752u, 0x9B6BF990u, 0x1EE33E9Bu)
};
enum { kIBSeekSet = 0, kIBSeekCur = 1, kIBSeekEnd = 2 };

struct IPluginBase : FUnknown {
  virtual tresult VST3_CALL initialize(FUnknown *context) = 0;
  virtual tresult VST3_CALL terminate() = 0;
  VST3_IID(0x22888DDBu, 0x156E45AEu, 0x8358B348u, 0x08190625u)
};

struct PFactoryInfo {
  char vendor[64];
  char url[256];
  char email[128];
  int32_t flags;
};
struct PClassInfo {
  char cid[16];
  int32_t cardinality;
  char category[32];
  char name[64];
};
struct PClassInfo2 {
  char cid[16];
  int32_t cardinality;
  char category[32];
  char name[64];
  uint32_t classFlags;
  char subCategories[128];
  char vendor[64];
  char version[64];
  char sdkVersion[64];
};

struct IPluginFactory : FUnknown {
  virtual tresult VST3_CALL getFactoryInfo(PFactoryInfo *info) = 0;
  virtual int32_t VST3_CALL countClasses() = 0;
  virtual tresult VST3_CALL getClassInfo(int32_t index, PClassInfo *info) = 0;
  virtual tresult VST3_CALL createInstance(FIDString cid, FIDString iid, void **obj) = 0;
  VST3_IID(0x7A4D811Cu, 0x52114A1Fu, 0xAED9D2EEu, 0x0B43BF9Fu)
};
struct IPluginFactory2 : IPluginFactory {
  virtual tresult VST3_CALL getClassInfo2(int32_t index, PClassInfo2 *info) = 0;
  VST3_IID(0x0007B650u, 0xF24B4C0Bu, 0xA464EDB9u, 0xF00B2ABBu)
};

enum { kManyInstances = 0x7FFFFFFF };
enum MediaTypes { kAudio = 0, kEvent = 1 };
enum BusDirections { kInput = 0, kOutput = 1 };
enum BusTypes { kMain = 0, kAux = 1 };
enum BusFlags { kDefaultActive = 1 };
enum IoModes { kSimple = 0, kAdvanced = 1, kOfflineProcessing = 2 };
enum SymbolicSampleSizes { kSample32 = 0, kSample64 = 1 };
enum ProcessModes { kRealtime = 0, kPrefetch = 1, kOffline = 2 };
enum : SpeakerArrangement { kSpeakerMono = (SpeakerArrangement)1 << 19, kSpeakerStereo = 3 };

struct BusInfo {
  int32_t mediaType;
  int32_t direction;
  int32_t channelCount;
  String128 name;
  int32_t busType;
  uint32_t flags;
};
struct RoutingInfo { int32_t mediaType; int32_t busIndex; int32_t channel; };

struct IComponent : IPluginBase {
  virtual tresult VST3_CALL getControllerClassId(char *classId) = 0;
  virtual tresult VST3_CALL setIoMode(int32_t mode) = 0;
  virtual int32_t VST3_CALL getBusCount(int32_t type, int32_t dir) = 0;
  virtual tresult VST3_CALL getBusInfo(int32_t type, int32_t dir, int32_t index, BusInfo &bus) = 0;
  virtual tresult VST3_CALL getRoutingInfo(RoutingInfo &inInfo, RoutingInfo &outInfo) = 0;
  virtual tresult VST3_CALL activateBus(int32_t type, int32_t dir, int32_t index, TBool state) = 0;
  virtual tresult VST3_CALL setActive(TBool state) = 0;
  virtual tresult VST3_CALL setState(IBStream *state) = 0;
  virtual tresult VST3_CALL getState(IBStream *state) = 0;
  VST3_IID(0xE831FF31u, 0xF2D54301u, 0x928EBBEEu, 0x25697802u)
};

struct IParamValueQueue : FUnknown {
  virtual ParamID VST3_CALL getParameterId() = 0;
  virtual int32_t VST3_CALL getPointCount() = 0;
  virtual tresult VST3_CALL getPoint(int32_t index, int32_t &sampleOffset, ParamValue &value) = 0;
  virtual tresult VST3_CALL addPoint(int32_t sampleOffset, ParamValue value, int32_t &index) = 0;
  VST3_IID(0x01263A18u, 0xED074F6Fu, 0x98C9D356u, 0x4686F9BAu)
};
struct IParameterChanges : FUnknown {
  virtual int32_t VST3_CALL getParameterCount() = 0;
  virtual IParamValueQueue *VST3_CALL getParameterData(int32_t index) = 0;
  virtual IParamValueQueue *VST3_CALL addParameterData(const ParamID &id, int32_t &index) = 0;
  VST3_IID(0xA4779663u, 0x0BB64A56u, 0xB44284A8u, 0x466FEB11u)
};

enum EventTypes : uint16_t {
  kNoteOnEvent = 0, kNoteOffEvent = 1, kDataEvent = 2, kPolyPressureEvent = 3,
  kNoteExpressionValueEvent = 4, kNoteExpressionTextEvent = 5, kChordEvent = 6,
  kScaleEvent = 7, kLegacyMIDICCOutEvent = 65535
};
enum NoteExpressionTypeIDs : uint32_t {
  kVolumeTypeID = 0, kPanTypeID = 1, kTuningTypeID = 2, kVibratoTypeID = 3,
  kExpressionTypeID = 4, kBrightnessTypeID = 5
};
enum LegacyCtrl { kCtrlAfterTouch = 128, kCtrlPitchBend = 129 };

struct NoteOnEvent { int16_t channel; int16_t pitch; float tuning; float velocity; int32_t length; int32_t noteId; };
struct NoteOffEvent { int16_t channel; int16_t pitch; float velocity; int32_t noteId; float tuning; };
struct PolyPressureEvent { int16_t channel; int16_t pitch; float pressure; int32_t noteId; };
struct NoteExpressionValueEvent { uint32_t typeId; int32_t noteId; double value; };
struct DataEvent { uint32_t size; uint32_t type; const uint8_t *bytes; };
struct LegacyMIDICCOutEvent { uint8_t controlNumber; int8_t channel; int8_t value; int8_t value2; };
struct Event {
  int32_t busIndex;
  int32_t sampleOffset;
  double ppqPosition;
  uint16_t flags;
  uint16_t type;
  union {
    NoteOnEvent noteOn;
    NoteOffEvent noteOff;
    PolyPressureEvent polyPressure;
    NoteExpressionValueEvent noteExpressionValue;
    DataEvent data;
    LegacyMIDICCOutEvent midiCCOut;
    double _align;
    uint8_t _size[24]; /* sizeof(Event) == 48 like the reference layout */
  };
};
static_assert(sizeof(Event) == 48, "VST3 Event layout");

struct IEventList : FUnknown {
  virtual int32_t VST3_CALL getEventCount() = 0;
  virtual tresult VST3_CALL getEvent(int32_t index, Event &e) = 0;
  virtual tresult VST3_CALL addEvent(Event &e) = 0;
  VST3_IID(0x3A2C4214u, 0x346349FEu, 0xB2C4F397u, 0xB9695A44u)
};

struct ProcessSetup { int32_t processMode; int32_t symbolicSampleSize; int32_t maxSamplesPerBlock; double sampleRate; };
struct AudioBusBuffers {
  int32_t numChannels;
  uint64_t silenceFlags;
  union { float **channelBuffers32; double **channelBuffers64; };
};
struct Chord { uint8_t keyNote; uint8_t rootNote; int16_t chordMask; };
struct FrameRate { uint32_t framesPerSecond; uint32_t flags; };
enum ProcessContextStates : uint32_t {
  kPlaying = 1u << 1, kCycleActive = 1u << 2, kRecording = 1u << 3, kSystemTimeValid = 1u << 8,
  kProjectTimeMusicValid = 1u << 9, kTempoValid = 1u << 10, kBarPositionValid = 1u << 11,
  kCycleValid = 1u << 12, kTimeSigValid = 1u << 13, kSmpteValid = 1u << 14, kClockValid = 1u << 15,
  kContTimeValid = 1u << 17, kChordValid = 1u << 18
};
struct ProcessContext {
  uint32_t state;
  double sampleRate;
  int64_t projectTimeSamples;
  int64_t systemTime;
  int64_t continousTimeSamples;
  double projectTimeMusic;
  double barPositionMusic;
  double cycleStartMusic;
  double cycleEndMusic;
  double tempo;
  int32_t timeSigNumerator;
  int32_t timeSigDenominator;
  Chord chord;
  int32_t smpteOffsetSubframes;
  FrameRate frameRate;
  int32_t samplesToNextClock;
};
struct ProcessData {
  int32_t processMode;
  int32_t symbolicSampleSize;
  int32_t numSamples;
  int32_t numInputs;
  int32_t numOutputs;
  AudioBusBuffers *inputs;
  AudioBusBuffers *outputs;
  IParameterChanges *inputParameterChanges;
  IParameterChanges *outputParameterChanges;
  IEventList *inputEvents;
  IEventList *outputEvents;
  ProcessContext *processContext;
};

struct IAudioProcessor : FUnknown {
  virtual tresult VST3_CALL setBusArrangements(SpeakerArrangement *inputs, int32_t numIns,
                                               SpeakerArrangement *outputs, int32_t numOuts) = 0;
  virtual tresult VST3_CALL getBusArrangement(int32_t dir, int32_t index, SpeakerArrangement &arr) = 0;
  virtual tresult VST3_CALL canProcessSampleSize(int32_t symbolicSampleSize) = 0;
  virtual uint32_t VST3_CALL getLatencySamples() = 0;
  virtual tresult VST3_CALL setupProcessing(ProcessSetup &setup) = 0;
  virtual tresult VST3_CALL setProcessing(TBool state) = 0;
  virtual tresult VST3_CALL process(ProcessData &data) = 0;
  virtual uint32_t VST3_CALL getTailSamples() = 0;
  VST3_IID(0x42043F99u, 0xB7DA453Cu, 0xA569E79Du, 0x9AAEC33Du)
};

struct ParameterInfo {
  ParamID id;
  String128 title;
  String128 shortTitle;
  String128 units;
  int32_t stepCount;
  ParamValue defaultNormalizedValue;
  UnitID unitId;
  int32_t flags;
};
enum ParameterFlags { kCanAutomate = 1, kIsReadOnly = 1 << 1, kIsWrapAround = 1 << 2, kIsList = 1 << 3,
                      kIsHidden = 1 << 4, kIsProgramChange = 1 << 15, kIsBypass = 1 << 16 };

struct IComponentHandler : FUnknown {
  virtual tresult VST3_CALL beginEdit(ParamID id) = 0;
  virtual tresult VST3_CALL performEdit(ParamID id, ParamValue valueNormalized) = 0;
  virtual tresult VST3_CALL endEdit(ParamID id) = 0;
  virtual tresult VST3_CALL restartComponent(int32_t flags) = 0;
  VST3_IID(0x93A0BEA3u, 0x0BD045DBu, 0x8E890B0Cu, 0xC1E46AC6u)
};

struct IPlugView;
struct IEditController : IPluginBase {
  virtual tresult VST3_CALL setComponentState(IBStream *state) = 0;
  virtual tresult VST3_CALL setState(IBStream *state) = 0;
  virtual tresult VST3_CALL getState(IBStream *state) = 0;
  virtual int32_t VST3_CALL getParameterCount() = 0;
  virtual tresult VST3_CALL getParameterInfo(int32_t paramIndex, ParameterInfo &info) = 0;
  virtual tresult VST3_CALL getParamStringByValue(ParamID id, ParamValue valueNormalized, TChar *string) = 0;
  virtual tresult VST3_CALL getParamValueByString(ParamID id, TChar *string, ParamValue &valueNormalized) = 0;
  virtual ParamValue VST3_CALL normalizedParamToPlain(ParamID id, ParamValue valueNormalized) = 0;
  virtual ParamValue VST3_CALL plainParamToNormalized(ParamID id, ParamValue plainValue) = 0;
  virtual ParamValue VST3_CALL getParamNormalized(ParamID id) = 0;
  virtual tresult VST3_CALL setParamNormalized(ParamID id, ParamValue value) = 0;
  virtual tresult VST3_CALL setComponentHandler(IComponentHandler *handler) = 0;
  virtual IPlugView *VST3_CALL createView(FIDString name) = 0;
  VST3_IID(0xDCD7BBE3u, 0x7742448Du, 0xA874AACCu, 0x979C759Eu)
};

/* MIDI controller -> parameter mapping (optional controller interface). */
struct IMidiMapping : FUnknown {
  virtual tresult VST3_CALL getMidiControllerAssignment(int32_t busIndex, int16_t channel,
                                                        int16_t midiControllerNumber, ParamID &id) = 0;
  VST3_IID(0xDF0FF9F7u, 0x49B74669u, 0xB63AB732u, 0x7ADBF5E5u)
};

struct IHostApplication : FUnknown {
  virtual tresult VST3_CALL getName(String128 name) = 0;
  virtual tresult VST3_CALL createInstance(char *cid, char *iid, void **obj) = 0;
  VST3_IID(0x58E595CCu, 0xDB2D4969u, 0x8B6AAF8Cu, 0x36A664E5u)
};

} // namespace vst3

#endif /* SOUNDLOOP_VST3_ABI_H */
