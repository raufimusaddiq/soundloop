# Soundloop native monitor daemon (manual build; audio/build.ts does the same).
CC ?= gcc
CFLAGS ?= -O2 -Wall
BUILD ?= ../../.soundloop/audio-build

UNAME_S := $(shell uname -s 2>/dev/null)
ifeq ($(OS),Windows_NT)
  EXE := .exe
  LIBS := -lole32 -lwinmm -lm
else ifeq ($(UNAME_S),Darwin)
  EXE :=
  LIBS := -framework CoreFoundation -framework CoreAudio -framework AudioToolbox -lm
else
  EXE :=
  LIBS := -ldl -lpthread -lm
endif

.PHONY: all clean
all: $(BUILD)/monitor-daemon$(EXE)

$(BUILD)/monitor-daemon$(EXE): monitor-daemon.c vendor/miniaudio.h
	@mkdir -p $(BUILD)
	$(CC) $(CFLAGS) monitor-daemon.c -o $@ $(LIBS)

clean:
	rm -rf $(BUILD)
