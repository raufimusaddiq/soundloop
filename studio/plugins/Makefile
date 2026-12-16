# Soundloop CLAP + VST3 hosts and test plugins (Cargo-free Rust, pure std).
# Manual build; TypeScript build.ts compiles the same sources with rustc.
RUSTC ?= rustc
RUSTFLAGS ?= --edition 2024 -O
BUILD ?= ../../.soundloop/plugins-build
PLUGINS := testsynth testgain crash scancrash badlayout badinit badversion manyparams testmulti
VST3_PLUGINS := testgain testcrash

UNAME_S := $(shell uname -s 2>/dev/null)
ifeq ($(OS),Windows_NT)
  EXE := .exe
  VST3_ARCH := x86_64-win
  VST3_EXT := vst3
else ifeq ($(UNAME_S),Darwin)
  EXE :=
  VST3_ARCH := MacOS
  VST3_EXT :=
else
  EXE :=
  VST3_ARCH := $(shell uname -m)-linux
  VST3_EXT := so
endif
VST3_MOD = $(BUILD)/test-plugins/vst3/$(1).vst3/Contents/$(VST3_ARCH)/$(1)$(if $(VST3_EXT),.$(VST3_EXT))
PROTOCOL_TEST := $(BUILD)/protocol-test$(EXE)

.PHONY: all clean test vst3
all: $(BUILD)/clap-host$(EXE) $(PLUGINS:%=$(BUILD)/test-plugins/%.clap) vst3
vst3: $(BUILD)/vst3-host$(EXE) $(foreach p,$(VST3_PLUGINS),$(call VST3_MOD,$(p)))

test: all $(PROTOCOL_TEST)
	$(PROTOCOL_TEST) $(BUILD)/clap-host$(EXE) $(BUILD)/test-plugins/badinit.clap $(BUILD)/test-plugins/badversion.clap $(BUILD)/test-plugins/testsynth.clap $(BUILD)/test-plugins/testgain.clap $(BUILD)/test-plugins/testmulti.clap

$(BUILD)/clap-host$(EXE): host/clap_host.rs host/host_common.rs host/clap_abi.rs
	@mkdir -p $(BUILD)
	$(RUSTC) $(RUSTFLAGS) host/clap_host.rs -o $@

$(BUILD)/protocol-test$(EXE): host/protocol_test.rs
	@mkdir -p $(BUILD)
	$(RUSTC) $(RUSTFLAGS) host/protocol_test.rs -o $@

$(BUILD)/test-plugins/%.clap: test-plugins/%.rs host/clap_abi.rs
	@mkdir -p $(BUILD)/test-plugins
	$(RUSTC) $(RUSTFLAGS) --crate-type cdylib $< -o $@

$(BUILD)/vst3-host$(EXE): host/vst3_host.rs host/host_common.rs host/vst3_abi.rs
	@mkdir -p $(BUILD)
	$(RUSTC) $(RUSTFLAGS) host/vst3_host.rs -o $@

# macOS bundles also get Contents/Info.plist (same keys as build.ts vst3InfoPlist).
define VST3_RULE
$(call VST3_MOD,$(1)): test-plugins/vst3/$(1).rs test-plugins/vst3/vst3_testplug.rs host/vst3_abi.rs
	@mkdir -p $$(dir $$@)
	$$(RUSTC) $$(RUSTFLAGS) --crate-type cdylib $$< -o $$@
ifeq ($(UNAME_S),Darwin)
	printf '%s\n' '<?xml version="1.0" encoding="UTF-8"?>' \
	  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">' \
	  '<plist version="1.0"><dict>' \
	  '<key>CFBundleDevelopmentRegion</key><string>English</string>' \
	  '<key>CFBundleExecutable</key><string>$(1)</string>' \
	  '<key>CFBundleIdentifier</key><string>dev.soundloop.test.vst3.$(1)</string>' \
	  '<key>CFBundleInfoDictionaryVersion</key><string>6.0</string>' \
	  '<key>CFBundleName</key><string>$(1)</string>' \
	  '<key>CFBundlePackageType</key><string>BNDL</string>' \
	  '<key>CFBundleSignature</key><string>????</string>' \
	  '<key>CFBundleVersion</key><string>1.0.0</string>' \
	  '</dict></plist>' > $(BUILD)/test-plugins/vst3/$(1).vst3/Contents/Info.plist
endif
endef
$(foreach p,$(VST3_PLUGINS),$(eval $(call VST3_RULE,$(p))))

clean:
	rm -rf $(BUILD)
