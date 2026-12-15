# Soundloop CLAP + VST3 hosts and test plugins (manual build; TypeScript build.ts does the same).
CC ?= gcc
CXX ?= g++
CXXFLAGS ?= -O2 -Wall -std=c++17 -fno-exceptions -fno-rtti
CFLAGS ?= -O2 -Wall -Wextra
INC := vendor/clap
BUILD ?= ../../.soundloop/plugins-build
PLUGINS := testsynth testgain crash scancrash badlayout badinit badversion manyparams testmulti
VST3_INC := vendor/vst3
VST3_PLUGINS := testgain testcrash

UNAME_S := $(shell uname -s 2>/dev/null)
ifeq ($(OS),Windows_NT)
  EXE := .exe
  HOST_LIBS := -lm
  SHARED_FLAGS := -shared
  VST3_ARCH := x86_64-win
  VST3_EXT := vst3
else ifeq ($(UNAME_S),Darwin)
  EXE :=
  HOST_LIBS := -lm
  SHARED_FLAGS := -dynamiclib
  VST3_ARCH := MacOS
  VST3_EXT :=
else
  EXE :=
  HOST_LIBS := -ldl -lpthread -lm
  SHARED_FLAGS := -shared -fPIC
  VST3_ARCH := $(shell uname -m)-linux
  VST3_EXT := so
endif
VST3_MOD = $(BUILD)/test-plugins/vst3/$(1).vst3/Contents/$(VST3_ARCH)/$(1)$(if $(VST3_EXT),.$(VST3_EXT))

.PHONY: all clean test sanitize vst3
all: $(BUILD)/clap-host$(EXE) $(PLUGINS:%=$(BUILD)/test-plugins/%.clap) vst3
vst3: $(BUILD)/vst3-host$(EXE) $(foreach p,$(VST3_PLUGINS),$(call VST3_MOD,$(p)))

# Sanitizer-backed protocol tests (malformed JSON, deinit/version failure paths).
STRICT := -fsanitize=address,undefined -fno-omit-frame-pointer -g
sanitize:
	@mkdir -p $(BUILD)/sanitize/test-plugins
	$(CC) $(CFLAGS) $(STRICT) -I$(INC) host/clap-host.c -o $(BUILD)/sanitize/clap-host$(EXE) $(HOST_LIBS)
	$(CC) $(CFLAGS) -I$(INC) host/protocol-test.c -o $(BUILD)/sanitize/protocol-test$(EXE)
	$(CC) $(CFLAGS) $(SHARED_FLAGS) -I$(INC) test-plugins/badinit.c -o $(BUILD)/sanitize/test-plugins/badinit.clap -lm
	$(CC) $(CFLAGS) $(SHARED_FLAGS) -I$(INC) test-plugins/badversion.c -o $(BUILD)/sanitize/test-plugins/badversion.clap -lm
	$(BUILD)/sanitize/protocol-test$(EXE) $(BUILD)/sanitize/clap-host$(EXE) $(BUILD)/sanitize/test-plugins/badinit.clap $(BUILD)/sanitize/test-plugins/badversion.clap

$(BUILD)/clap-host$(EXE): host/clap-host.c
	@mkdir -p $(BUILD)
	$(CC) $(CFLAGS) -I$(INC) host/clap-host.c -o $@ $(HOST_LIBS)

$(BUILD)/test-plugins/%.clap: test-plugins/%.c
	@mkdir -p $(BUILD)/test-plugins
	$(CC) $(CFLAGS) $(SHARED_FLAGS) -I$(INC) $< -o $@ -lm

$(BUILD)/vst3-host$(EXE): host/vst3-host.cpp host/host-common.h vendor/vst3/vst3_abi.h
	@mkdir -p $(BUILD)
	$(CXX) $(CXXFLAGS) -I$(VST3_INC) host/vst3-host.cpp -o $@ $(HOST_LIBS)

define VST3_RULE
$(call VST3_MOD,$(1)): test-plugins/vst3/$(1).cpp test-plugins/vst3/testgain.cpp vendor/vst3/vst3_abi.h
	@mkdir -p $$(dir $$@)
	$$(CXX) $$(CXXFLAGS) $$(SHARED_FLAGS) -I$$(VST3_INC) $$< -o $$@ -lm
endef
$(foreach p,$(VST3_PLUGINS),$(eval $(call VST3_RULE,$(p))))

clean:
	rm -rf $(BUILD)
