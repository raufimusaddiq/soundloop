# Soundloop CLAP host + test plugins (manual build; TypeScript build.ts does the same).
CC ?= gcc
CFLAGS ?= -O2 -Wall -Wextra
INC := vendor/clap
BUILD ?= ../../.soundloop/plugins-build
PLUGINS := testsynth testgain crash scancrash badlayout badinit badversion manyparams

.PHONY: all clean test sanitize
all: $(BUILD)/clap-host $(PLUGINS:%=$(BUILD)/test-plugins/%.clap)

# Sanitizer-backed protocol tests (malformed JSON, deinit/version failure paths).
STRICT := -fsanitize=address,undefined -fno-omit-frame-pointer -g
sanitize:
	@mkdir -p $(BUILD)/sanitize/test-plugins
	$(CC) $(CFLAGS) $(STRICT) -I$(INC) host/clap-host.c -o $(BUILD)/sanitize/clap-host -ldl -lpthread -lm
	$(CC) $(CFLAGS) -I$(INC) host/protocol-test.c -o $(BUILD)/sanitize/protocol-test
	$(CC) $(CFLAGS) -shared -fPIC -I$(INC) test-plugins/badinit.c -o $(BUILD)/sanitize/test-plugins/badinit.clap -lm
	$(CC) $(CFLAGS) -shared -fPIC -I$(INC) test-plugins/badversion.c -o $(BUILD)/sanitize/test-plugins/badversion.clap -lm
	$(BUILD)/sanitize/protocol-test $(BUILD)/sanitize/clap-host $(BUILD)/sanitize/test-plugins/badinit.clap $(BUILD)/sanitize/test-plugins/badversion.clap

$(BUILD)/clap-host: host/clap-host.c
	@mkdir -p $(BUILD)
	$(CC) $(CFLAGS) -I$(INC) host/clap-host.c -o $@ -ldl -lpthread -lm

$(BUILD)/test-plugins/%.clap: test-plugins/%.c
	@mkdir -p $(BUILD)/test-plugins
	$(CC) $(CFLAGS) -shared -fPIC -I$(INC) $< -o $@ -lm

clean:
	rm -rf $(BUILD)
