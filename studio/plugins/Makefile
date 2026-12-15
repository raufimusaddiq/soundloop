# Soundloop CLAP host + test plugins (manual build; TypeScript build.ts does the same).
CC ?= gcc
CFLAGS ?= -O2 -Wall -Wextra
INC := vendor/clap
BUILD ?= ../../.soundloop/plugins-build
PLUGINS := testsynth testgain crash scancrash badlayout badinit badversion manyparams testmulti

UNAME_S := $(shell uname -s 2>/dev/null)
ifeq ($(OS),Windows_NT)
  EXE := .exe
  HOST_LIBS := -lm
  SHARED_FLAGS := -shared
else ifeq ($(UNAME_S),Darwin)
  EXE :=
  HOST_LIBS := -lm
  SHARED_FLAGS := -dynamiclib
else
  EXE :=
  HOST_LIBS := -ldl -lpthread -lm
  SHARED_FLAGS := -shared -fPIC
endif

.PHONY: all clean test sanitize
all: $(BUILD)/clap-host$(EXE) $(PLUGINS:%=$(BUILD)/test-plugins/%.clap)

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

clean:
	rm -rf $(BUILD)
