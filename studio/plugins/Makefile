# Soundloop CLAP host + test plugins (manual build; TypeScript build.ts does the same).
CC ?= gcc
CFLAGS ?= -O2 -Wall -Wextra
INC := vendor/clap
BUILD ?= ../../.soundloop/plugins-build
PLUGINS := testsynth testgain crash scancrash

.PHONY: all clean test
all: $(BUILD)/clap-host $(PLUGINS:%=$(BUILD)/test-plugins/%.clap)

$(BUILD)/clap-host: host/clap-host.c
	@mkdir -p $(BUILD)
	$(CC) $(CFLAGS) -I$(INC) host/clap-host.c -o $@ -ldl -lpthread -lm

$(BUILD)/test-plugins/%.clap: test-plugins/%.c
	@mkdir -p $(BUILD)/test-plugins
	$(CC) $(CFLAGS) -shared -fPIC -I$(INC) $< -o $@ -lm

clean:
	rm -rf $(BUILD)
