import { romSha256 } from './rom-sha256.js';

const emulatorHooks = {
    updateDebugInfo: () => {},
    setSaveStatus: () => {},
};
const DMG_CLOCK_HZ = 4_194_304;
const CYCLES_PER_FRAME = 70_224; // PPU dots, independent of the CPU speed.
const VRAM_DMA_BLOCK_DOTS = 32;
const SPEED_SWITCH_T_CYCLES = 8_200;
const DIV = 0xFF04;
const TIMA = 0xFF05;
const TMA = 0xFF06;
const TAC = 0xFF07;
const LCDC_TIMED_BITS = 0x7E; // OBJ controls, window enable, maps, and tile data selection.
const PIXEL_TRANSFER_STARTUP_DOTS = 8; // Count dots at the MMU write, after the CPU bus cycle.
const WINDOW_FETCH_DOTS = 6;
const TIMER_INTERRUPT = 0x04;
const SERIAL_INTERRUPT = 0x08;
const TIMER_PERIODS = [1024, 16, 64, 256]; // T-cycles per falling edge, indexed by TAC bits 0–1.
const BOOT_DIVIDER_PHASE = {
    DMG: 0xABC8,
    // CGB A–E compatibility handoff, aligned to the M-cycle measured by Mooneye.
    'CGB-DMG': 0x2674,
};
// Bound the work in one callback when returning from a suspended tab.
const MAX_CATCH_UP_CYCLES = millisecondsToCycles(100);

function millisecondsToCycles(ms) {
    return Math.floor(ms * DMG_CLOCK_HZ / 1000);
}

let DebugOpcodes = [];
let currentRomChecksum = null;
function emitSaveStatus(message, timeout = 2000) {
    emulatorHooks.setSaveStatus(message, timeout);
}

function getSaveStorageKey(checksum = currentRomChecksum) {
    return checksum ? `jsboy_save_${checksum}` : null;
}

function getRtcStorageKey(checksum = currentRomChecksum) {
    return checksum ? `jsboy_rtc_${checksum}` : null;
}

function encodeRamData(ramData) {
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < ramData.length; i += chunkSize) {
        const chunk = ramData.subarray(i, i + chunkSize);
        binary += String.fromCharCode(...chunk);
    }
    return btoa(binary);
}

function parseRtcState(rawRtcState) {
    if (!rawRtcState) {
        return null;
    }

    try {
        return JSON.parse(rawRtcState);
    } catch (error) {
        console.error("Fehler beim Laden des RTC-Zustands:", error);
        return null;
    }
}

function persistRtcStateForKey(rtcStorageKey, state) {
    if (!rtcStorageKey) {
        return;
    }

    localStorage.setItem(rtcStorageKey, JSON.stringify(state));
}
export function configureEmulatorHooks(hooks = {}) {
    if (typeof hooks.updateDebugInfo === 'function') {
        emulatorHooks.updateDebugInfo = hooks.updateDebugInfo;
    }
    if (typeof hooks.setSaveStatus === 'function') {
        emulatorHooks.setSaveStatus = hooks.setSaveStatus;
    }
}
export function resetDebugOpcodes() {
    DebugOpcodes = [];
}
export class UnsupportedCartridgeError extends Error {
    constructor(type) {
        const hex = '0x' + type.toString(16).toUpperCase().padStart(2, '0');
        super(`Unsupported cartridge type ${hex}`);
        this.cartridgeType = hex;
    }
}

export function getCurrentRomChecksum() {
    return currentRomChecksum;
}

function legacyRomChecksum(romData) {
    let checksum = 0;
    for (let i = 0; i < romData.length; i++) {
        checksum = (checksum + romData[i] * (i % 257)) | 0;
    }
    // Previous versions included the minus sign for signed 32-bit results.
    return checksum.toString(16).padStart(8, '0');
}

// If storage is full, keep the assignment until it can be recorded on a load or save.
const pendingLegacyOwners = new Map();

function decodeStoredRam(encoded) {
    if (!encoded) return null;
    try {
        return atob(encoded);
    } catch (error) {
        console.error('Fehler beim Laden des Spielstands:', error);
        emitSaveStatus('Ladefehler!', 2000);
        return null;
    }
}

function readLegacySave(romData, checksum, cartridge, needRam, needRtc) {
    const legacy = legacyRomChecksum(romData);
    const ownerKey = `jsboy_legacy_owner_${legacy}`;
    const storedOwner = localStorage.getItem(ownerKey);
    const owner = storedOwner ?? pendingLegacyOwners.get(ownerKey);
    if (owner && owner !== checksum) return null;

    const ram = needRam ? decodeStoredRam(localStorage.getItem(getSaveStorageKey(legacy))) : null;
    const rtc = needRtc ? parseRtcState(localStorage.getItem(getRtcStorageKey(legacy))) : null;
    if (!ram && !rtc) return null;
    if (ram && ram.length > cartridge.ram.length) return null;

    // Bind RAM and RTC together while preserving the original records as a backup.
    if (storedOwner === null) {
        try {
            localStorage.setItem(ownerKey, checksum);
            pendingLegacyOwners.delete(ownerKey);
        } catch (error) {
            pendingLegacyOwners.set(ownerKey, checksum);
            cartridge.pendingOwnerKey = ownerKey;
            console.warn('Zuordnung des alten Spielstands konnte nicht gespeichert werden.', error);
        }
    }
    return { ram, rtc };
}

function restoreCartridgeSave(cartridge, romData, checksum) {
    const ram = localStorage.getItem(cartridge.saveKey);
    const hasRtc = cartridge instanceof MBC3;
    const rtc = hasRtc ? localStorage.getItem(cartridge.rtcKey) : null;
    const needRam = ram === null;
    const needRtc = hasRtc && rtc === null;
    emitSaveStatus('', null);
    const legacy = (needRam || needRtc)
        ? readLegacySave(romData, checksum, cartridge, needRam, needRtc)
        : null;
    const clock = rtc ? parseRtcState(rtc) : legacy?.rtc;
    if (clock) cartridge.restoreRtc(clock);
    const decoded = needRam ? legacy?.ram : decodeStoredRam(ram);
    if (!decoded) return;
    if (decoded.length > cartridge.ram.length) throw new RangeError('Save exceeds cartridge RAM');
    for (let i = 0; i < decoded.length; i++) cartridge.ram[i] = decoded.charCodeAt(i);
    emitSaveStatus('Spielstand gefunden & geladen.', 2000);
}

function detectHardwareMode(romData, model) {
    const cgbFlag = romData[0x0143];
    if (cgbFlag === 0x80 || cgbFlag === 0xC0) return 'CGB';
    return model === 'CGB' ? 'CGB-DMG' : 'DMG';
}

function cgbCompatTitleChecksum(romData) {
    const oldLicensee = romData[0x014B];
    const nintendo = oldLicensee === 0x01 ||
        (oldLicensee === 0x33 && romData[0x0144] === 0x30 && romData[0x0145] === 0x31);
    if (!nintendo) return 0;

    let checksum = 0;
    for (let address = 0x0134; address <= 0x0143; address++) {
        checksum += romData[address];
    }
    return checksum & 0xFF;
}

        // --- Joypad ---
        class Joypad {
            constructor(mmu) {
                 this.mmu = mmu;
                this.keys = {
                    RIGHT: false, LEFT: false, UP: false, DOWN: false,
                    A: false, B: false, SELECT: false, START: false
                };
                this.column = 0x00;
            }

            keyDown(key) {
                this.keys[key] = true;
                let ifReg = this.mmu.readByte(0xFF0F);
                this.mmu.writeByte(0xFF0F, ifReg | 0x10);
            }
            keyUp(key) { this.keys[key] = false; }

            writeByte(value) {
                this.column = value & 0x30;
            }

            readByte() {
                let val = 0x0F;

                if ((this.column & 0x10) === 0) { // P14: Direction keys
                    if (this.keys.RIGHT) val &= ~0x01;
                    if (this.keys.LEFT)  val &= ~0x02;
                    if (this.keys.UP)    val &= ~0x04;
                    if (this.keys.DOWN)  val &= ~0x08;
                }
                if ((this.column & 0x20) === 0) { // P15: Action keys
                    if (this.keys.A)      val &= ~0x01;
                    if (this.keys.B)      val &= ~0x02;
                    if (this.keys.SELECT) val &= ~0x04;
                    if (this.keys.START)  val &= ~0x08;
                }
                return val | this.column | 0xC0;
            }
        }

        // --- Memory Bank Controllers (MBC) ---
        class ROMOnly {
            constructor(romData) {
                this.romData = romData;
            }

            readByte(address) {
                if (address >= 0x0000 && address <= 0x7FFF) {
                    return this.romData[address];
                }
                if (address >= 0xA000 && address <= 0xBFFF) {
                    return 0xFF; // No RAM
                }
            }

            writeByte(address, value) {
                // ROM is read-only, no RAM
            }
        }

        class SaveRamCartridge {
            constructor(ramSize, savedRam, checksum) {
                this.ram = new Uint8Array(ramSize);
                this.saveKey = getSaveStorageKey(checksum);
                this.saveDebounceTimer = null;
                if (savedRam) this.ram.set(savedRam);
            }

            requestSave() {
                if (!this.saveKey) return;
                clearTimeout(this.saveDebounceTimer);
                this.saveDebounceTimer = setTimeout(() => {
                    try {
                        this.flushSave();
                    } catch (error) {
                        console.error("Fehler beim Speichern des Spielstands:", error);
                    }
                }, 1500);
            }

            flushSave() {
                if (this.saveDebounceTimer === null) return;
                try {
                    this.writeSave();
                } catch (error) {
                    // Leave the save pending so the next write or ROM switch can retry.
                    emitSaveStatus("Spielstand konnte nicht gespeichert werden.", 2000);
                    throw error;
                }
                clearTimeout(this.saveDebounceTimer);
                this.saveDebounceTimer = null;
                emitSaveStatus("Spielstand gespeichert.", 2000);
            }

            writeSave() {
                const ownerKey = this.pendingOwnerKey;
                if (ownerKey && pendingLegacyOwners.has(ownerKey)) {
                    if (localStorage.getItem(ownerKey) === null) {
                        localStorage.setItem(ownerKey, pendingLegacyOwners.get(ownerKey));
                    }
                    pendingLegacyOwners.delete(ownerKey);
                }
                this.pendingOwnerKey = null;
                localStorage.setItem(this.saveKey, encodeRamData(this.ram));
            }
        }

        class MBC1 extends SaveRamCartridge {
            constructor(romData, savedRam = null, checksum) {
                super(0x8000, savedRam, checksum);
                this.romData = romData;
                this.romBankCount = Math.ceil(romData.length / 0x4000);
                this.hasBankedRam = romData[0x0149] === 0x03; // 32 KiB SRAM
                this.romBankLow = 1;
                this.bankHigh = 0;
                this.ramEnabled = false;
                this.mode = 0;
            }

            get ramBankOffset() {
                return this.mode === 1 && this.hasBankedRam ? this.bankHigh * 0x2000 : 0;
            }

            readByte(address) {
                if (address >= 0x0000 && address <= 0x3FFF) {
                    const bank = this.mode === 1 ? (this.bankHigh << 5) % this.romBankCount : 0;
                    return this.romData[bank * 0x4000 + address];
                }
                if (address >= 0x4000 && address <= 0x7FFF) {
                    const bank = ((this.bankHigh << 5) | this.romBankLow) % this.romBankCount;
                    return this.romData[bank * 0x4000 + (address - 0x4000)];
                }
                if (address >= 0xA000 && address <= 0xBFFF) {
                    if (!this.ramEnabled) {
                        return 0xFF;
                    }
                    return this.ram[this.ramBankOffset + (address - 0xA000)];
                }
                return 0xFF;
            }

            writeByte(address, value) {
                if (address >= 0x0000 && address <= 0x1FFF) {
                    this.ramEnabled = (value & 0x0F) === 0x0A;
                } else if (address >= 0x2000 && address <= 0x3FFF) {
                    this.romBankLow = (value & 0x1F) || 1;
                } else if (address >= 0x4000 && address <= 0x5FFF) {
                    // Both modes latch the same register. The mode controls which banks are visible.
                    this.bankHigh = value & 0x03;
                } else if (address >= 0x6000 && address <= 0x7FFF) {
                    this.mode = value & 0x01;
                } else if (address >= 0xA000 && address <= 0xBFFF) {
                    if (this.ramEnabled) {
                        this.ram[this.ramBankOffset + (address - 0xA000)] = value;
                        this.requestSave();
                    }
                }
            }
        }

        class MBC3 extends SaveRamCartridge {
            constructor(romData, savedRam = null, savedRtc = null, checksum) {
                super(0x8000, savedRam, checksum);
                this.romData = romData;
                this.rtcKey = getRtcStorageKey(checksum);
                this.romBank = 1;
                this.ramBank = 0;
                this.ramEnabled = false;
                this.rtcEpochMs = Date.now();
                this.rtcOffsetSeconds = 0;
                this.rtcHalted = false;
                this.rtcHaltSeconds = 0;
                this.rtcDayCarry = 0;
                this.rtcLatchState = 0;
                this.restoreRtc(savedRtc);
            }

            restoreRtc(savedRtc) {
                if (savedRtc) {
                    this.rtcEpochMs = savedRtc.rtcEpochMs ?? this.rtcEpochMs;
                    this.rtcOffsetSeconds = savedRtc.rtcOffsetSeconds ?? this.rtcOffsetSeconds;
                    this.rtcHalted = savedRtc.rtcHalted ?? this.rtcHalted;
                    this.rtcHaltSeconds = savedRtc.rtcHaltSeconds ?? this.rtcHaltSeconds;
                    this.rtcDayCarry = savedRtc.rtcDayCarry ?? this.rtcDayCarry;
                }
                this.latchedRtcRegisters = this._computeRtcRegisters();
            }

            _getRtcTotalSeconds() {
                if (this.rtcHalted) {
                    return this.rtcHaltSeconds;
                }

                const elapsedSeconds = Math.floor((Date.now() - this.rtcEpochMs) / 1000);
                return this.rtcOffsetSeconds + elapsedSeconds;
            }

            _computeRtcRegisters() {
                const totalSeconds = this._getRtcTotalSeconds();
                const seconds = totalSeconds % 60;
                const totalMinutes = Math.floor(totalSeconds / 60);
                const minutes = totalMinutes % 60;
                const totalHours = Math.floor(totalMinutes / 60);
                const hours = totalHours % 24;
                const totalDays = Math.floor(totalHours / 24);
                const days = totalDays & 0x1FF;
                const dayHigh = (days >> 8) & 0x01;
                const carry = this.rtcDayCarry || totalDays > 0x1FF ? 0x80 : 0x00;
                const halt = this.rtcHalted ? 0x40 : 0x00;

                return {
                    0x08: seconds & 0x3F,
                    0x09: minutes & 0x3F,
                    0x0A: hours & 0x1F,
                    0x0B: days & 0xFF,
                    0x0C: dayHigh | halt | carry,
                };
            }

            _applyRtcRegisters(registers) {
                const days = ((registers[0x0C] & 0x01) << 8) | registers[0x0B];
                const totalSeconds = (((days * 24) + registers[0x0A]) * 60 + registers[0x09]) * 60 + registers[0x08];

                this.rtcDayCarry = (registers[0x0C] & 0x80) !== 0 ? 1 : 0;
                this.rtcHalted = (registers[0x0C] & 0x40) !== 0;

                if (this.rtcHalted) {
                    this.rtcHaltSeconds = totalSeconds;
                } else {
                    this.rtcOffsetSeconds = totalSeconds;
                    this.rtcEpochMs = Date.now();
                }
            }

            _writeRtcRegister(register, value) {
                const registers = this._computeRtcRegisters();

                switch (register) {
                    case 0x08:
                        registers[0x08] = value % 60;
                        break;
                    case 0x09:
                        registers[0x09] = value % 60;
                        break;
                    case 0x0A:
                        registers[0x0A] = value % 24;
                        break;
                    case 0x0B:
                        registers[0x0B] = value & 0xFF;
                        break;
                    case 0x0C:
                        registers[0x0C] = value & 0xC1;
                        break;
                    default:
                        return;
                }

                this._applyRtcRegisters(registers);
            }

            _getRtcState() {
                return {
                    rtcEpochMs: this.rtcEpochMs,
                    rtcOffsetSeconds: this.rtcOffsetSeconds,
                    rtcHalted: this.rtcHalted,
                    rtcHaltSeconds: this.rtcHaltSeconds,
                    rtcDayCarry: this.rtcDayCarry,
                };
            }

            readByte(address) {
                if (address >= 0x0000 && address <= 0x3FFF) {
                    return this.romData[address];
                }
                if (address >= 0x4000 && address <= 0x7FFF) {
                    const offset = this.romBank * 0x4000;
                    return this.romData[offset + (address - 0x4000)];
                }
                if (address >= 0xA000 && address <= 0xBFFF) {
                    if (this.ramEnabled) {
                        if (this.ramBank <= 0x03) {
                             const offset = this.ramBank * 0x2000;
                             return this.ram[offset + (address - 0xA000)];
                        }
                        if (this.ramBank >= 0x08 && this.ramBank <= 0x0C) {
                            return this.latchedRtcRegisters[this.ramBank] ?? 0xFF;
                        }
                        return 0xFF;
                    }
                    return 0xFF;
                }
            }

            writeByte(address, value) {
                 if (address >= 0x0000 && address <= 0x1FFF) {
                    this.ramEnabled = (value & 0x0F) === 0x0A;
                } else if (address >= 0x2000 && address <= 0x3FFF) {
                    let bank = value & 0x7F;
                    if (bank === 0) bank = 1;
                    this.romBank = bank;
                } else if (address >= 0x4000 && address <= 0x5FFF) {
                    this.ramBank = value & 0x0F;
                } else if (address >= 0x6000 && address <= 0x7FFF) {
                    const latchValue = value & 0x01;
                    if (this.rtcLatchState === 0 && latchValue === 1) {
                        this.latchedRtcRegisters = this._computeRtcRegisters();
                    }
                    this.rtcLatchState = latchValue;
                } else if (address >= 0xA000 && address <= 0xBFFF) {
                    if (this.ramEnabled) {
                         if (this.ramBank <= 0x03) {
                            const offset = this.ramBank * 0x2000;
                            this.ram[offset + (address - 0xA000)] = value;
                            this.requestSave();
                         } else if (this.ramBank >= 0x08 && this.ramBank <= 0x0C) {
                            this._writeRtcRegister(this.ramBank, value);
                            this.latchedRtcRegisters = this._computeRtcRegisters();
                            this.requestSave();
                         }
                    }
                }
            }
            writeSave() {
                super.writeSave();
                persistRtcStateForKey(this.rtcKey, this._getRtcState());
            }
        }

        class MBC5 extends SaveRamCartridge {
            constructor(romData, gameboy = null, savedRam = null, checksum) {
                super(0x20000, savedRam, checksum);
                this.romData = romData;
                const cartridgeType = romData[0x0147];
                this.hasRumble = cartridgeType >= 0x1C && cartridgeType <= 0x1E;
                this.romBank = 1;
                this.ramBank = 0;
                this.ramEnabled = false;
                this.gameboy = gameboy;
            }

            readByte(address) {
                if (address >= 0x0000 && address <= 0x3FFF) {
                    return this.romData[address];
                }
                if (address >= 0x4000 && address <= 0x7FFF) {
                    const romOffset = this.romBank * 0x4000;
                    return this.romData[romOffset + (address - 0x4000)];
                }
                if (address >= 0xA000 && address <= 0xBFFF) {
                    if (this.ramEnabled) {
                        const ramOffset = this.ramBank * 0x2000;
                        return this.ram[ramOffset + (address - 0xA000)];
                    }
                    return 0xFF;
                }
                return 0xFF;
            }

            writeByte(address, value) {
                if (address >= 0x0000 && address <= 0x1FFF) {
                    this.ramEnabled = (value & 0x0F) === 0x0A;
                } else if (address >= 0x2000 && address <= 0x2FFF) {
                    const bankLower = value;
                    this.romBank = (this.romBank & 0x100) | bankLower;
                } else if (address >= 0x3000 && address <= 0x3FFF) {
                    const bankUpper = (value & 0x01) << 8;
                    this.romBank = (this.romBank & 0xFF) | bankUpper;
                } else if (address >= 0x4000 && address <= 0x5FFF) {
                    this.ramBank = value & (this.hasRumble ? 0x07 : 0x0F);
                    if (this.hasRumble && this.gameboy && typeof this.gameboy.setRumble === 'function') {
                        this.gameboy.setRumble((value & 0x08) !== 0);
                    }
                } else if (address >= 0xA000 && address <= 0xBFFF) {
                    if (this.ramEnabled) {
                        const ramOffset = this.ramBank * 0x2000;
                        this.ram[ramOffset + (address - 0xA000)] = value;
                        this.requestSave();
                    }
                }
            }
        }

        function createCartridge(romData, gameboy, savedRam, savedRtc, checksum) {
            if (romData.length < 0x150) throw new RangeError('Incomplete ROM header');
            const type = romData[0x147];
            switch (type) {
                case 0x00:
                    return new ROMOnly(romData);
                case 0x01: case 0x02: case 0x03:
                    return new MBC1(romData, savedRam, checksum);
                case 0x0F: case 0x10: case 0x11: case 0x12: case 0x13:
                    return new MBC3(romData, savedRam, savedRtc, checksum);
                case 0x19: case 0x1A: case 0x1B: case 0x1C: case 0x1D: case 0x1E:
                    return new MBC5(romData, gameboy, savedRam, checksum);
                default:
                    throw new UnsupportedCartridgeError(type);
            }
        }

        // --- Memory Management Unit (MMU) ---
        class MMU {
            constructor(gameboy) {
                this.memory = new Uint8Array(0x10000);
                this.vramBanks = [
                    new Uint8Array(0x2000),
                    new Uint8Array(0x2000),
                ];
                this.wramBanks = Array.from({ length: 8 }, () => new Uint8Array(0x1000));
                this.bgPaletteData = new Uint8Array(0x40);
                this.objPaletteData = new Uint8Array(0x40);
                this.vramBank = 0;
                this.wramBank = 1;
                this.hdmaSource = 0;
                this.hdmaDestination = 0x8000;
                this.hdmaLength = 0x7F;
                this.hdmaActive = false;
                this.hdmaHblank = false;
                this.hdmaBlockDots = 0;
                this.bgPaletteIndex = 0;
                this.bgPaletteAutoIncrement = false;
                this.objPaletteIndex = 0;
                this.objPaletteAutoIncrement = false;
                this.joypad = new Joypad(this);
                this.apu = null;
                this.timer = null;
                this.mbc = null;
                this.gameboy = gameboy;
                this.oamDmaIndex = -1;
                this.oamDmaDelay = 0;
                this.oamDmaPhase = 0;
            }

            cpuBusBlocked(address) {
                if (!this.isOamDmaActive() || address >= 0xFF00) return false;
                if (address >= 0xFE00) return true; // OAM is the DMA destination.
                const source = this.oamDmaSource;
                const sourceInVram = source >= 0x8000 && source < 0xA000;
                const targetInVram = address >= 0x8000 && address < 0xA000;
                if (sourceInVram) return targetInVram;
                // Cartridge memory and WRAM share a bus on DMG and use separate buses on CGB.
                if (this.gameboy.hardwareMode === 'DMG') return !targetInVram;
                if (source >= 0xC000) return address >= 0xC000;
                return address < 0x8000 || (address >= 0xA000 && address < 0xC000);
            }

            readCpuByte(address) {
                return this.cpuBusBlocked(address) ? 0xFF : this.readByte(address);
            }

            writeCpuByte(address, value) {
                if (!this.cpuBusBlocked(address)) this.writeByte(address, value);
            }

            isUnmappedIo(address) {
                if (address < 0xFF4C) {
                    return address === 0xFF03 || (address >= 0xFF08 && address <= 0xFF0E);
                }
                const mode = this.gameboy.hardwareMode;
                if (mode === 'CGB') return false;
                if (mode === 'DMG') return true;

                // CGB compatibility mode retains the bank and palette index readbacks,
                // scratch registers and PCM outputs, while the color features stay locked.
                return address !== 0xFF4F && address !== 0xFF68 && address !== 0xFF6A
                    && address !== 0xFF72 && address !== 0xFF73
                    && (address < 0xFF75 || address > 0xFF77);
            }

            readByte(address) {
                if (address <= 0x7FFF || (address >= 0xA000 && address <= 0xBFFF)) {
                    return this.mbc.readByte(address);
                }
                if (address >= 0xFF10 && address <= 0xFF3F) {
                    return this.apu.readByte(address);
                }
                if (address === 0xFF00) {
                    return this.joypad.readByte();
                }
                if (address >= 0xFF03 && address < 0xFF80) {
                    if (address === TAC) return this.memory[address] | 0xF8;
                    if (address === 0xFF0F) return this.memory[address] | 0xE0;
                    if (this.isUnmappedIo(address)) return 0xFF;
                    if (address === 0xFF76 || address === 0xFF77) return this.apu.readByte(address);
                }
                if (address >= 0x8000 && address <= 0x9FFF) {
                    if (this.gameboy.ppu.vramReadBlocked()) {
                        return 0xFF;
                    }
                    return this.readVramByte(address);
                }
                if (address >= 0xC000 && address <= 0xDFFF) {
                    return this.readWramByte(address);
                }
                if (address >= 0xFE00 && address <= 0xFE9F) {
                    if (this.isOamDmaActive() || this.gameboy.ppu.oamReadBlocked()) {
                        return 0xFF;
                    }
                    return this.memory[address];
                }
                if (address === 0xFF4F) {
                    return 0xFE | this.getActiveVramBank();
                }
                if (address === 0xFF4D) {
                    return this.getKey1Value();
                }
                if (address === 0xFF68) {
                    return 0x40 | (this.bgPaletteAutoIncrement ? 0x80 : 0x00) | (this.bgPaletteIndex & 0x3F);
                }
                if (address === 0xFF69) {
                    return this.readBgPaletteByte();
                }
                if (address === 0xFF6A) {
                    return 0x40 | (this.objPaletteAutoIncrement ? 0x80 : 0x00) | (this.objPaletteIndex & 0x3F);
                }
                if (address === 0xFF6B) {
                    return this.readObjPaletteByte();
                }
                if (address >= 0xFF51 && address <= 0xFF54) return 0xFF;
                if (address === 0xFF55) {
                    if (!this.gameboy || this.gameboy.hardwareMode !== 'CGB') {
                        return 0xFF;
                    }
                    return (this.hdmaActive ? 0x00 : 0x80) | (this.hdmaLength & 0x7F);
                }
                if (address === 0xFF70) {
                    return 0xF8 | this.getActiveWramBank();
                }
                 if (address >= 0xE000 && address <= 0xFDFF) {
                     return this.readWramByte(address - 0x2000);
                }
                return this.memory[address];
            }

            readWord(address) {
                return this.readByte(address) | (this.readByte((address + 1) & 0xFFFF) << 8);
            }

            writeByte(address, value) {
                if (address <= 0x7FFF || (address >= 0xA000 && address <= 0xBFFF)) {
                    this.mbc.writeByte(address, value);
                    return;
                }
                if (address >= 0xFF10 && address <= 0xFF3F) {
                    this.apu.writeByte(address, value);
                    return;
                }
                if (address === 0xFF00) {
                    this.joypad.writeByte(value);
                    return;
                }
                if (address >= 0xFF03 && address < 0xFF80) {
                    if (address >= DIV && address <= TAC) {
                        this.timer.writeRegister(address, value);
                        return;
                    }
                    if (this.isUnmappedIo(address)) return;
                    if (address === 0xFF76 || address === 0xFF77) return;
                    if (address === 0xFF75 && this.gameboy.hardwareMode === 'CGB-DMG') {
                        this.memory[address] = 0x8F | (value & 0x70);
                        return;
                    }
                }
                if (address === 0xFF40) {
                    const changed = this.memory[address] ^ value;
                    this.memory[address] = value;
                    if (changed & 0x80) this.gameboy.ppu.setLcdEnabled((value & 0x80) !== 0);
                    else if (changed & LCDC_TIMED_BITS) this.gameboy.ppu.recordLcdcChanges(changed, value);
                    return;
                }
                if (address === 0xFF41) {
                    this.memory[address] = (this.memory[address] & 7) | (value & 0x78) | 0x80;
                    this.gameboy.ppu.updateStat();
                    return;
                }
                if (address === 0xFF42 || address === 0xFF43) {
                    this.memory[address] = value;
                    this.gameboy.ppu.recordBackgroundScroll(address, value);
                    if (address === 0xFF43) this.gameboy.ppu.updateFineScroll(value);
                    return;
                }
                if (address === 0xFF44) return; // LY is read-only.
                if (address === 0xFF45) {
                    this.memory[address] = value;
                    this.gameboy.ppu.updateStat();
                    return;
                }
                if (address === 0xFF46) {
                    this.dmaTransfer(value);
                    return;
                }
                if (address >= 0xFF47 && address <= 0xFF49) {
                    this.gameboy.ppu.recordDmgPalette(address, value);
                    this.memory[address] = value;
                    return;
                }
                if (address === 0xFF4B) {
                    this.memory[address] = value;
                    this.gameboy.ppu.updateWindowPosition();
                    return;
                }
                if (address >= 0xFF51 && address <= 0xFF54) {
                    this.writeHdmaRegister(address, value);
                    return;
                }
                if (address === 0xFF55) {
                    this.writeHdmaControl(value);
                    return;
                }
                if (address === 0xFF01) {
                    this.memory[address] = value;
                    return;
                }
                if (address === 0xFF02) {
                    this.serialTransfer(value);
                    return;
                }
                if (address === 0xFF4D) {
                    this.writeKey1(value);
                    return;
                }
                if (address === 0xFF4F) {
                    if (this.gameboy && this.gameboy.hardwareMode === 'CGB') {
                        this.vramBank = value & 0x01;
                    }
                    this.memory[address] = 0xFE | this.getActiveVramBank();
                    return;
                }
                if (address === 0xFF68) {
                    this.bgPaletteIndex = value & 0x3F;
                    this.bgPaletteAutoIncrement = (value & 0x80) !== 0;
                    this.memory[address] = 0x40 | (this.bgPaletteAutoIncrement ? 0x80 : 0x00) | (this.bgPaletteIndex & 0x3F);
                    return;
                }
                if (address === 0xFF69) {
                    this.writeBgPaletteByte(value);
                    return;
                }
                if (address === 0xFF6A) {
                    this.objPaletteIndex = value & 0x3F;
                    this.objPaletteAutoIncrement = (value & 0x80) !== 0;
                    this.memory[address] = 0x40 | (this.objPaletteAutoIncrement ? 0x80 : 0x00) | (this.objPaletteIndex & 0x3F);
                    return;
                }
                if (address === 0xFF6B) {
                    this.writeObjPaletteByte(value);
                    return;
                }
                if (address >= 0x8000 && address <= 0x9FFF) {
                    if (this.gameboy.ppu.mode === 3) {
                        return;
                    }
                    this.writeVramByte(address, value);
                    return;
                }
                if (address >= 0xC000 && address <= 0xDFFF) {
                    this.writeWramByte(address, value);
                    return;
                }
                if (address >= 0xFE00 && address <= 0xFE9F) {
                    if (this.isOamDmaActive() || this.gameboy.ppu.oamWriteBlocked()) {
                        return;
                    }
                    this.memory[address] = value;
                    return;
                }
                if (address === 0xFF70) {
                    if (this.gameboy && this.gameboy.hardwareMode === 'CGB') {
                        const requestedBank = value & 0x07;
                        this.wramBank = requestedBank === 0 ? 1 : requestedBank;
                    } else {
                        this.wramBank = 1;
                    }
                    this.memory[address] = 0xF8 | this.getActiveWramBank();
                    return;
                }
                 if (address >= 0xE000 && address <= 0xFDFF) {
                    this.writeWramByte(address - 0x2000, value);
                    return;
                }
                this.memory[address] = value;
            }

            writeWord(address, value) {
                this.writeByte(address, value & 0xFF);
                this.writeByte((address + 1) & 0xFFFF, (value >> 8) & 0xFF);
            }

            isOamDmaActive() {
                return this.oamDmaIndex >= 0;
            }

            isPpuMode(mode) {
                return this.gameboy && this.gameboy.ppu && this.gameboy.ppu.mode === mode;
            }

            getActiveVramBank() {
                if (!this.gameboy || this.gameboy.hardwareMode !== 'CGB') {
                    return 0;
                }
                return this.vramBank & 0x01;
            }

            readVramByte(address) {
                return this.vramBanks[this.getActiveVramBank()][address - 0x8000];
            }

            readVramBankByte(address, bank = 0) {
                return this.vramBanks[bank & 0x01][address - 0x8000];
            }

            writeVramByte(address, value) {
                this.vramBanks[this.getActiveVramBank()][address - 0x8000] = value;
            }

            writeVramBankByte(address, bank, value) {
                this.vramBanks[bank & 0x01][address - 0x8000] = value;
            }

            readBgPaletteByte() {
                if (!this.gameboy || this.gameboy.hardwareMode !== 'CGB' || this.isPpuMode(3)) {
                    return 0xFF;
                }
                return this.bgPaletteData[this.bgPaletteIndex & 0x3F];
            }

            writeBgPaletteByte(value) {
                if (!this.gameboy || this.gameboy.hardwareMode !== 'CGB') {
                    return;
                }
                // Mode 3 blocks palette RAM writes while the index still auto-increments.
                if (!this.isPpuMode(3)) {
                    this.bgPaletteData[this.bgPaletteIndex & 0x3F] = value;
                }
                if (this.bgPaletteAutoIncrement) {
                    this.bgPaletteIndex = (this.bgPaletteIndex + 1) & 0x3F;
                    this.memory[0xFF68] = 0x40 | 0x80 | this.bgPaletteIndex;
                }
            }

            readObjPaletteByte() {
                if (!this.gameboy || this.gameboy.hardwareMode !== 'CGB' || this.isPpuMode(3)) {
                    return 0xFF;
                }
                return this.objPaletteData[this.objPaletteIndex & 0x3F];
            }

            writeObjPaletteByte(value) {
                if (!this.gameboy || this.gameboy.hardwareMode !== 'CGB') {
                    return;
                }
                if (!this.isPpuMode(3)) {
                    this.objPaletteData[this.objPaletteIndex & 0x3F] = value;
                }
                if (this.objPaletteAutoIncrement) {
                    this.objPaletteIndex = (this.objPaletteIndex + 1) & 0x3F;
                    this.memory[0xFF6A] = 0x40 | 0x80 | this.objPaletteIndex;
                }
            }

            initializeIoDefaults(hardwareMode) {
                const defaults = {
                    0xFF0F: 0xE1,
                    0xFF10: 0x80,
                    0xFF11: 0xBF,
                    0xFF12: 0xF3,
                    0xFF14: 0xBF,
                    0xFF16: 0x3F,
                    0xFF17: 0x00,
                    0xFF19: 0xBF,
                    0xFF1A: 0x7F,
                    0xFF1B: 0xFF,
                    0xFF1C: 0x9F,
                    0xFF1E: 0xBF,
                    0xFF20: 0xFF,
                    0xFF21: 0x00,
                    0xFF22: 0x00,
                    0xFF23: 0xBF,
                    0xFF24: 0x77,
                    0xFF25: 0xF3,
                    0xFF26: 0xF1,
                    0xFF40: 0x91,
                    0xFF41: 0x85,
                    0xFF42: 0x00,
                    0xFF43: 0x00,
                    0xFF44: 0x00,
                    0xFF45: 0x00,
                    0xFF47: 0xFC,
                    0xFF48: 0xFF,
                    0xFF49: 0xFF,
                    0xFF4A: 0x00,
                    0xFF4B: 0x00,
                    0xFFFF: 0x00,
                };

                Object.entries(defaults).forEach(([address, value]) => {
                    this.memory[Number(address)] = value;
                });

                this.memory[0xFF46] = hardwareMode === 'DMG' ? 0xFF : 0x00;
                this.memory[0xFF4D] = hardwareMode === 'CGB' ? 0x00 : 0xFF;
                this.memory[0xFF4F] = 0xFE;
                this.memory[0xFF51] = 0x00;
                this.memory[0xFF52] = 0x00;
                this.memory[0xFF53] = 0x00;
                this.memory[0xFF54] = 0x00;
                this.memory[0xFF55] = 0xFF;
                this.memory[0xFF68] = 0x40;
                this.memory[0xFF6A] = 0x40;
                this.memory[0xFF70] = 0xF9;

                if (hardwareMode === 'CGB-DMG') {
                    // The compatibility boot leaves the registered trademark glyph in tile $19.
                    const trademarkRows = [0x3C, 0x42, 0xB9, 0xA5, 0xB9, 0xA5, 0x42, 0x3C];
                    for (let row = 0; row < trademarkRows.length; row++) {
                        this.writeVramBankByte(0x8190 + row * 2, 0, trademarkRows[row]);
                    }
                    // The boot ROM fills one BG palette and two OBJ palettes with auto-increment on.
                    this.writeByte(0xFF68, 0x80 | 8);
                    this.writeByte(0xFF6A, 0x80 | 16);
                    this.memory[0xFF75] = 0x8F;
                }
            }

            getActiveWramBank() {
                if (!this.gameboy || this.gameboy.hardwareMode !== 'CGB') {
                    return 1;
                }
                return this.wramBank & 0x07 || 1;
            }

            readWramByte(address) {
                if (address >= 0xC000 && address <= 0xCFFF) {
                    return this.wramBanks[0][address - 0xC000];
                }
                return this.wramBanks[this.getActiveWramBank()][address - 0xD000];
            }

            writeWramByte(address, value) {
                if (address >= 0xC000 && address <= 0xCFFF) {
                    this.wramBanks[0][address - 0xC000] = value;
                    return;
                }
                this.wramBanks[this.getActiveWramBank()][address - 0xD000] = value;
            }

            step(cycles) {
                if (this.oamDmaDelay === 0 && !this.isOamDmaActive()) return;

                this.oamDmaPhase += cycles;
                while (this.oamDmaPhase >= 4) {
                    this.oamDmaPhase -= 4;
                    if (this.oamDmaDelay > 0 && --this.oamDmaDelay === 0) {
                        this.oamDmaSource = this.oamDmaNextSource;
                        this.oamDmaIndex = 0;
                    }
                    if (!this.isOamDmaActive()) {
                        if (this.oamDmaDelay === 0) break;
                        continue;
                    }
                    // The last byte still owns the bus throughout its write cycle.
                    if (this.oamDmaIndex === 0xA0) {
                        this.oamDmaIndex = -1;
                        continue;
                    }
                    const index = this.oamDmaIndex++;
                    const address = this.oamDmaSource + index;
                    this.memory[0xFE00 + index] = address >= 0x8000 && address <= 0x9FFF
                        ? this.readVramByte(address)
                        : this.readByte(address);
                }
            }

            getKey1Value() {
                if (!this.gameboy || this.gameboy.hardwareMode !== 'CGB') {
                    return 0xFF;
                }
                return 0x7E | (this.gameboy.doubleSpeed ? 0x80 : 0) | Number(this.gameboy.prepareSpeedSwitch);
            }

            writeKey1(value) {
                if (!this.gameboy || this.gameboy.hardwareMode !== 'CGB') {
                    return;
                }
                this.gameboy.prepareSpeedSwitch = (value & 0x01) !== 0;
            }

            writeHdmaRegister(address, value) {
                if (this.gameboy.hardwareMode !== 'CGB') return;

                switch (address) {
                    case 0xFF51: this.hdmaSource = (value << 8) | (this.hdmaSource & 0xF0); break;
                    case 0xFF52: this.hdmaSource = (this.hdmaSource & 0xFF00) | (value & 0xF0); break;
                    case 0xFF53: this.hdmaDestination = 0x8000 | ((value & 0x1F) << 8) | (this.hdmaDestination & 0xF0); break;
                    case 0xFF54: this.hdmaDestination = (this.hdmaDestination & 0xFF00) | (value & 0xF0); break;
                }
            }

            writeHdmaControl(value) {
                if (this.gameboy.hardwareMode !== 'CGB') return;
                if (this.hdmaActive) {
                    if (this.hdmaHblank && (value & 0x80) === 0) {
                        // On cancellation, FF55 reads back the written count with bit 7 set.
                        this.hdmaLength = value & 0x7F;
                        this.hdmaActive = false;
                        this.hdmaBlockDots = 0;
                    }
                    return;
                }

                const lcdOn = (this.memory[0xFF40] & 0x80) !== 0;
                this.hdmaLength = value & 0x7F;
                this.hdmaHblank = (value & 0x80) !== 0;
                this.hdmaActive = true;
                if (!this.hdmaHblank) {
                    this.hdmaBlockDots = VRAM_DMA_BLOCK_DOTS;
                } else if (!lcdOn || (this.isPpuMode(0) && !this.gameboy.ppu.lcdStarting)) {
                    // LCD off starts one block immediately, just like HBlank.
                    this.startHblankDma();
                }
            }

            startHblankDma() {
                if (this.hdmaActive && this.hdmaHblank && !this.gameboy.cpu.halted) {
                    this.hdmaBlockDots = VRAM_DMA_BLOCK_DOTS;
                }
            }

            stepVramDma(dots) {
                if (this.hdmaBlockDots === 0) return;

                const bank = this.getActiveVramBank();
                const previous = this.hdmaBlockDots;
                this.hdmaBlockDots = Math.max(0, previous - dots);
                const bytes = (previous >> 1) - (this.hdmaBlockDots >> 1);
                for (let i = 0; i < bytes; i++) {
                    const source = this.hdmaSource;
                    const validSource = source < 0x8000 || (source >= 0xA000 && source < 0xE000);
                    this.writeVramBankByte(this.hdmaDestination++, bank, validSource ? this.readByte(source) : 0xFF);
                    this.hdmaSource = (source + 1) & 0xFFFF;
                }

                if (this.hdmaBlockDots > 0) return;
                if (this.hdmaLength === 0 || this.hdmaDestination === 0xA000) {
                    this.hdmaActive = false;
                    this.hdmaLength = 0x7F;
                    this.hdmaDestination &= 0x9FFF;
                } else {
                    this.hdmaLength--;
                    if (!this.hdmaHblank) this.hdmaBlockDots = VRAM_DMA_BLOCK_DOTS;
                }
            }

            serialTransfer(value) {
                // An SC write drives the internal clock low before latching the new control bits.
                // The old transfer can therefore shift SB even when this write cancels it.
                if (this.serialClockHigh) this.shiftSerialBit();
                const fast = this.gameboy.hardwareMode === 'CGB' && (value & 2) !== 0;
                this.memory[0xFF02] = value | (this.gameboy.hardwareMode === 'CGB' ? 0x7C : 0x7E);
                this.serialHalfPeriod = (value & 0x81) === 0x81 ? (fast ? 8 : 256) : 0;
                this.serialClockHigh = false;
                this.serialBits = 0;
                this.serialOutgoing = 0;
            }

            stepSerial(divider, cycles) {
                const period = this.serialHalfPeriod;
                // SC starts the clock low; its transitions follow falling edges of DIV bit 7 (or 2).
                const edges = Math.floor(((divider & (period - 1)) + cycles) / period);
                for (let i = 0; i < edges && this.serialHalfPeriod; i++) this.serialClockEdge();
            }

            serialClockEdge() {
                this.serialClockHigh = !this.serialClockHigh;
                if (this.serialClockHigh) return;

                this.shiftSerialBit();
                if (++this.serialBits === 8) {
                    this.serialHalfPeriod = 0;
                    this.memory[0xFF02] &= ~0x80;
                    this.memory[0xFF0F] |= SERIAL_INTERRUPT;
                    if (this.serialOutgoing >= 0x20 && this.serialOutgoing <= 0x7E) {
                        console.log(`Serial: ${String.fromCharCode(this.serialOutgoing)}`);
                    }
                }
            }

            shiftSerialBit() {
                const data = this.memory[0xFF01];
                this.serialOutgoing = (this.serialOutgoing << 1) | (data >> 7);
                this.memory[0xFF01] = (data << 1) | 1; // An unconnected input is pulled high.
            }

            dmaTransfer(value) {
                this.memory[0xFF46] = value;
                // The old copy (if any) keeps running until the new one starts in M2.
                this.oamDmaNextSource = (value >= 0xE0 ? value & 0xDF : value) << 8;
                this.oamDmaDelay = 2;
                this.oamDmaPhase = 0;
            }

            loadRom(romData, savedRam, savedRtc = null, hardwareMode = 'DMG', checksum) {
                const cartridge = createCartridge(romData, this.gameboy, savedRam, savedRtc, checksum);
                if (checksum) {
                    if (cartridge instanceof SaveRamCartridge) restoreCartridgeSave(cartridge, romData, checksum);
                    else emitSaveStatus('', null);
                }
                this.mbc = cartridge;
                this.gameboy.hardwareMode = hardwareMode;
                this.memory.fill(0);
                this.oamDmaIndex = -1;
                this.oamDmaDelay = 0;
                this.oamDmaPhase = 0;
                this.vramBank = 0;
                this.wramBank = 1;
                this.hdmaSource = 0;
                this.hdmaDestination = 0x8000;
                this.hdmaLength = 0x7F;
                this.hdmaActive = false;
                this.hdmaHblank = false;
                this.hdmaBlockDots = 0;
                this.bgPaletteIndex = 0;
                this.bgPaletteAutoIncrement = false;
                this.objPaletteIndex = 0;
                this.objPaletteAutoIncrement = false;
                if (this.gameboy) {
                    this.gameboy.doubleSpeed = false;
                    this.gameboy.prepareSpeedSwitch = false;
                }
                this.vramBanks[0].fill(0);
                this.vramBanks[1].fill(0);
                this.wramBanks.forEach((bank) => bank.fill(0));
                this.bgPaletteData.fill(0);
                this.objPaletteData.fill(0);
                this.initializeIoDefaults(hardwareMode);
                this.memory[0xFF02] = hardwareMode === 'CGB' ? 0x7F : 0x7E;
                this.serialHalfPeriod = 0;
                this.serialClockHigh = false;
                console.log(`MMU: ROM loaded, size: ${romData.length} Bytes.`);
            }
        }

        // --- Timer ---
        class Timer {
            constructor(mmu) {
                this.mmu = mmu;
                this.memory = mmu.memory;
                this.divider = 0;
                this.reloadDelay = 0;  // T-cycles from overflow to reload and interrupt.
                this.reloadWindow = 0; // T-cycles during which TMA drives TIMA.
            }

            reset() {
                const mode = this.mmu.gameboy.hardwareMode;
                this.divider = BOOT_DIVIDER_PHASE[mode] ?? (this.memory[DIV] << 8);
                this.memory[DIV] = this.divider >>> 8;
                this.memory[TIMA] = 0;
                this.memory[TMA] = 0;
                this.memory[TAC] = 0;
                this.reloadDelay = 0;
                this.reloadWindow = 0;
            }

            get period() {
                const control = this.memory[TAC];
                return (control & 4) ? TIMER_PERIODS[control & 3] : 0;
            }

            get inputHigh() {
                return (this.divider & (this.period >>> 1)) !== 0;
            }

            get apuDividerMask() {
                return this.mmu.gameboy.doubleSpeed ? 0x2000 : 0x1000;
            }

            get apuDividerHigh() {
                return (this.divider & this.apuDividerMask) !== 0;
            }

            incrementTima() {
                if (this.reloadWindow > 0) return;
                this.memory[TIMA]++;
                if (this.memory[TIMA] === 0) this.reloadDelay = 4;
            }

            step(cycles) {
                if (this.mmu.serialHalfPeriod) this.mmu.stepSerial(this.divider, cycles);
                const apuHalfPeriod = this.apuDividerMask;
                const apuPhase = this.divider & (apuHalfPeriod * 2 - 1);
                const apuCycles = apuPhase + cycles;
                const period = this.period;
                while (cycles > 0) {
                    // The divider keeps its phase while TIMA waits for the reload.
                    const untilEdge = period ? period - (this.divider & (period - 1)) : Infinity;
                    const elapsed = Math.min(cycles, untilEdge, this.reloadDelay || Infinity);
                    this.divider = (this.divider + elapsed) & 0xFFFF;
                    this.reloadWindow = Math.max(0, this.reloadWindow - elapsed);
                    if (this.reloadDelay > 0) {
                        this.reloadDelay -= elapsed;
                        if (this.reloadDelay === 0) {
                            this.memory[TIMA] = this.memory[TMA];
                            this.memory[0xFF0F] |= TIMER_INTERRUPT;
                            this.reloadWindow = 4;
                        }
                    }
                    if (elapsed === untilEdge) this.incrementTima();
                    cycles -= elapsed;
                }
                this.memory[DIV] = this.divider >>> 8;
                for (let edge = (apuPhase & apuHalfPeriod) + apuHalfPeriod; edge <= apuCycles; edge += apuHalfPeriod) {
                    if (edge & apuHalfPeriod) this.mmu.apu.reloadPulseEnvelopes();
                    else this.mmu.apu.clockFrameSequencer();
                }
            }

            writeRegister(address, value) {
                switch (address) {
                    case DIV:
                    case TAC: {
                        const wasHigh = this.inputHigh;
                        if (address === DIV) {
                            const apuEdge = this.apuDividerHigh;
                            if (this.divider & (this.mmu.serialHalfPeriod >>> 1)) this.mmu.serialClockEdge();
                            this.divider = 0;
                            this.memory[DIV] = 0;
                            if (apuEdge) this.mmu.apu.clockFrameSequencer();
                        } else {
                            this.memory[TAC] = value & 7;
                        }
                        if (wasHigh && !this.inputHigh) this.incrementTima();
                        break;
                    }
                    case TIMA:
                        if (this.reloadWindow > 0) break;
                        this.memory[TIMA] = value;
                        this.reloadDelay = 0;
                        break;
                    case TMA:
                        this.memory[TMA] = value;
                        if (this.reloadWindow > 0) this.memory[TIMA] = value;
                        break;
                }
            }
        }

        // --- Picture Processing Unit (PPU) ---
        class PPU {
            constructor(mmu, screenCtx) {
                this.mmu = mmu;
                this.ctx = screenCtx;
                this.SCREEN_WIDTH = 160;
                this.SCREEN_HEIGHT = 144;
                this.screenData = this.ctx.createImageData(this.SCREEN_WIDTH, this.SCREEN_HEIGHT);
                this.lineSprites = new Uint16Array(10);
                this.spriteCount = 0;
                // One fetch delay per BG or window tile, including the partially visible tiles.
                this.tileFetchDelays = new Uint8Array(44);
                this.tileFetchDelaySprite = new Uint8Array(44);
                this.pixelFetchDelays = new Uint8Array(this.SCREEN_WIDTH);
                this.objFetchDelays = new Uint8Array(this.lineSprites.length);
                this.objFirstPixelDots = new Uint16Array(this.lineSprites.length);
                this.objFetchHeights = new Uint8Array(this.lineSprites.length * 2);
                this.objEnableChanges = [];
                this.objSizeChanges = [];
                this.tileSelectChanges = [];
                this.tileMapChanges = [];
                this.backgroundScrollChanges = [];
                this.windowControlChanges = [];
                this.windowFetchPlan = [];
                this.windowStarts = [];
                this.bgTileFetchBytes = new Uint8Array((this.SCREEN_WIDTH / 8 + 1) * 2);
                this.bgTileFetchAttributes = new Uint8Array(this.bgTileFetchBytes.length / 2);
                this.windowTileFetchBytes = new Uint8Array(this.bgTileFetchBytes.length);
                this.windowTileFetchAttributes = new Uint8Array(this.windowTileFetchBytes.length / 2);
                this.objPixelVisible = new Uint8Array(this.SCREEN_WIDTH);
                // Mode 3 write history for BGP, OBP0 and OBP1 in CGB compatibility mode.
                this.dmgPalettes = Array.from({ length: 3 }, () => ({
                    startValue: 0,
                    changes: [],
                    pixels: new Uint8Array(this.SCREEN_WIDTH),
                }));
                this.bgLineBuffer = new Uint8Array(this.SCREEN_WIDTH);
                this.bgPriorityBuffer = new Uint8Array(this.SCREEN_WIDTH);
                this.objPixelClaimed = new Uint8Array(this.SCREEN_WIDTH);
                this.palette = [[155, 188, 15], [139, 172, 15], [48, 98, 48], [15, 56, 15]];
                this.reset();
            }

            reset() {
                this.mode = this.isCgbMode() ? 2 : 1;
                this.modeClock = this.isCgbMode() ? 0 : 400;
                this.line = this.isCgbMode() ? 0 : 153;
                this.windowLineCounter = 0;
                this.lcdStarting = false;
                this.blankFirstFrame = false;
                this.statLine = false;
                this.mode3Penalty = 0;
                this.pixelTransferScroll = 0;
                this.objEnabledAtMode3Start = false;
                this.lastFetchedSprite = -1;
                this.objEnableChanges.length = 0;
                this.objSizeChanges.length = 0;
                this.tileSelectChanges.length = 0;
                this.tileMapChanges.length = 0;
                this.backgroundScrollChanges.length = 0;
                this.clearWindowFetchPlan();
                // A coincident TILE_SEL rise can reuse a byte from an earlier scanline.
                this.tileSelectReadLatch = 0;
                for (const palette of this.dmgPalettes) palette.changes.length = 0;
                this.lineEnding = false;
                this.bgLineBuffer.fill(0);
                this.bgPriorityBuffer.fill(0);
                this.screenData.data.fill(0);
                this.updateStat();
            }

            isCgbMode() {
                return this.mmu.gameboy && this.mmu.gameboy.hardwareMode === 'CGB';
            }

            getBackgroundTileAttributes(tileMapSelect, tileMapIndex) {
                const attributes = this.isCgbMode() ? this.mmu.readVramBankByte(tileMapSelect + tileMapIndex, 1) : 0;
                return this.decodeBackgroundTileAttributes(attributes);
            }

            decodeBackgroundTileAttributes(attributes) {
                return {
                    paletteNumber: attributes & 0x07,
                    vramBank: (attributes >> 3) & 0x01,
                    xFlip: (attributes & 0x20) !== 0,
                    yFlip: (attributes & 0x40) !== 0,
                    bgPriority: (attributes & 0x80) !== 0,
                };
            }

            readBackgroundTileId(tileMapSelect, tileMapIndex) {
                if (this.isCgbMode()) {
                    return this.mmu.readVramBankByte(tileMapSelect + tileMapIndex, 0);
                }
                return this.mmu.readByte(tileMapSelect + tileMapIndex);
            }

            readTilePixelBytes(tileAddress, vramBank) {
                if (!this.isCgbMode()) {
                    return {
                        byte1: this.mmu.readByte(tileAddress),
                        byte2: this.mmu.readByte(tileAddress + 1),
                    };
                }

                return {
                    byte1: this.mmu.readVramBankByte(tileAddress, vramBank & 0x01),
                    byte2: this.mmu.readVramBankByte(tileAddress + 1, vramBank & 0x01),
                };
            }

            decodeCgbColor(lowByte, highByte) {
                const colorValue = lowByte | (highByte << 8);
                const red = colorValue & 0x1F;
                const green = (colorValue >> 5) & 0x1F;
                const blue = (colorValue >> 10) & 0x1F;

                return [
                    (red << 3) | (red >> 2),
                    (green << 3) | (green >> 2),
                    (blue << 3) | (blue >> 2),
                ];
            }

            getCgbPaletteColor(paletteData, paletteNumber, colorId) {
                const colorOffset = ((paletteNumber & 0x07) * 8) + ((colorId & 0x03) * 2);
                return this.decodeCgbColor(
                    paletteData[colorOffset],
                    paletteData[colorOffset + 1],
                );
            }

            getBackgroundColor(colorId, tileAttributes, bgp) {
                if (this.isCgbMode()) {
                    return this.getCgbPaletteColor(
                        this.mmu.bgPaletteData,
                        tileAttributes.paletteNumber,
                        colorId,
                    );
                }

                const colorIndex = (bgp >> (colorId * 2)) & 0x03;
                return this.palette[colorIndex];
            }

            getSpriteColor(colorId, attributes, paletteReg) {
                if (this.isCgbMode()) {
                    return this.getCgbPaletteColor(
                        this.mmu.objPaletteData,
                        attributes & 0x07,
                        colorId,
                    );
                }

                const colorIndex = (paletteReg >> (colorId * 2)) & 0x03;
                return this.palette[colorIndex];
            }

            setLcdEnabled(enabled) {
                this.mode = 0;
                this.modeClock = 0;
                this.line = 0;
                this.windowLineCounter = 0;
                this.lcdStarting = enabled;
                this.blankFirstFrame = enabled;
                this.mode3Penalty = 0;
                this.objEnableChanges.length = 0;
                this.objSizeChanges.length = 0;
                this.tileSelectChanges.length = 0;
                this.tileMapChanges.length = 0;
                this.backgroundScrollChanges.length = 0;
                this.clearWindowFetchPlan();
                for (const palette of this.dmgPalettes) palette.changes.length = 0;
                this.lineEnding = false;
                this.updateStat();
                if (!enabled) {
                    if (this.mmu.hdmaActive && this.mmu.hdmaHblank) {
                        this.mmu.hdmaHblank = false;
                        this.mmu.hdmaBlockDots ||= VRAM_DMA_BLOCK_DOTS;
                    }
                    this.screenData.data.fill(0xFF);
                    this.renderFrame();
                }
            }

            getWindowX(lcdc) {
                const io = this.mmu.memory;
                if (!(lcdc & 0x20) || (!this.isCgbMode() && !(lcdc & 1)) || this.line < io[0xFF4A]) return Infinity;
                return io[0xFF4B] - 7;
            }

            clearWindowFetchPlan() {
                this.windowControlChanges.length = 0;
                this.windowFetchPlan.length = 0;
                this.windowStarts.length = 0;
            }

            preparePixelTransfer() {
                const io = this.mmu.memory;
                const lcdc = io[0xFF40];
                const colorHardware = this.mmu.gameboy.hardwareMode !== 'DMG';
                this.pixelTransferScroll = io[0xFF43] & 7;
                this.coarseScrollAtMode3Start = io[0xFF43] >> 3;
                this.verticalScrollAtMode3Start = io[0xFF42];
                this.pixelTransferWindowX = Math.min(this.getWindowX(lcdc), this.SCREEN_WIDTH);
                this.windowXAtMode3Start = io[0xFF4B] - 7;
                this.windowEnabledAtMode3Start = (lcdc & 0x20) !== 0;
                this.objEnabledAtMode3Start = (lcdc & 0x02) !== 0;
                this.objHeightAtMode3Start = (lcdc & 0x04) ? 16 : 8;
                this.unsignedTilesAtMode3Start = (lcdc & 0x10) !== 0;
                this.tileMapsAtMode3Start = lcdc & 0x48;
                this.objEnableChanges.length = 0;
                this.objSizeChanges.length = 0;
                this.tileSelectChanges.length = 0;
                this.tileMapChanges.length = 0;
                this.backgroundScrollChanges.length = 0;
                this.clearWindowFetchPlan();
                if (this.mmu.gameboy.hardwareMode === 'CGB-DMG') {
                    for (let index = 0; index < this.dmgPalettes.length; index++) {
                        const palette = this.dmgPalettes[index];
                        palette.startValue = io[0xFF47 + index];
                        palette.changes.length = 0;
                    }
                }
                this.spriteCount = 0;
                // Color hardware fetches OBJ data even when the LCD mixer is hiding it.
                if ((colorHardware || this.objEnabledAtMode3Start) && !this.mmu.isOamDmaActive()) {
                    for (let address = 0xFE00; address < 0xFEA0 && this.spriteCount < 10; address += 4) {
                        const row = this.line + 16 - io[address];
                        if (row >= 0 && row < this.objHeightAtMode3Start) this.lineSprites[this.spriteCount++] = address;
                    }
                }
                this.updatePixelTransferDelays();
            }

            isColorPixelTransferStarting() {
                return this.mode === 3 && this.modeClock < PIXEL_TRANSFER_STARTUP_DOTS && this.mmu.gameboy.hardwareMode !== 'DMG';
            }

            updateFineScroll(value) {
                if (!this.isColorPixelTransferStarting()) return;
                const scroll = value & 7;
                if (scroll === this.pixelTransferScroll) return;
                this.pixelTransferScroll = scroll;
                if (this.windowControlChanges.length) this.buildWindowFetchPlan();
                else this.updatePixelTransferDelays();
            }

            recordBackgroundScroll(address, value) {
                if (this.mode !== 3 || this.mmu.gameboy.hardwareMode === 'DMG') return;
                const previous = this.backgroundScrollChanges.at(-1);
                const previousColumn = previous?.column ?? this.coarseScrollAtMode3Start;
                const previousY = previous?.y ?? this.verticalScrollAtMode3Start;
                const column = address === 0xFF43 ? (value & 0xF8) >> 3 : previousColumn;
                const y = address === 0xFF42 ? value & 0xFF : previousY;
                if (column !== previousColumn || y !== previousY) {
                    this.backgroundScrollChanges.push({ dot: this.modeClock, column, y });
                }
            }

            updateWindowPosition() {
                if (this.mode !== 3 || this.mmu.gameboy.hardwareMode === 'DMG') return;
                if (!this.isColorPixelTransferStarting() || this.windowControlChanges.length) {
                    this.recordWindowControls(this.mmu.memory[0xFF40]);
                    return;
                }
                this.windowXAtMode3Start = this.mmu.memory[0xFF4B] - 7;
                const windowX = Math.min(this.getWindowX(this.mmu.memory[0xFF40]), this.SCREEN_WIDTH);
                if (windowX === this.pixelTransferWindowX) return;
                this.pixelTransferWindowX = windowX;
                this.updatePixelTransferDelays();
            }

            getBackgroundScrollX() {
                const scx = this.mmu.memory[0xFF43];
                return this.mmu.gameboy.hardwareMode === 'DMG' ? scx : (scx & 0xF8) | this.pixelTransferScroll;
            }

            updatePixelTransferDelays(addWindowPause = true) {
                const io = this.mmu.memory;
                const colorHardware = this.mmu.gameboy.hardwareMode !== 'DMG';
                const scroll = this.pixelTransferScroll;
                const windowX = this.pixelTransferWindowX;
                const windowVisible = windowX < this.SCREEN_WIDTH;
                const windowPause = windowVisible && addWindowPause ? WINDOW_FETCH_DOTS : 0;
                this.mode3Penalty = scroll + windowPause;
                this.lastFetchedSprite = -1;
                if (colorHardware) {
                    this.pixelFetchDelays.fill(0);
                    this.objFetchDelays.fill(0);
                    if (windowPause) this.pixelFetchDelays[Math.max(0, windowX)] = this.windowOutputPause(windowX);
                }
                if (this.spriteCount === 0) return;
                this.tileFetchDelays.fill(0);
                for (let sprite = 0; sprite < this.spriteCount; sprite++) {
                    const address = this.lineSprites[sprite];
                    const x = io[address + 1] - 8;
                    if (x >= 160) continue; // Offscreen objects still use one of the ten slots.
                    const inWindow = windowVisible && x >= windowX;
                    const tileX = inWindow ? x - windowX : x + scroll;
                    const tile = (inWindow ? 23 : 1) + (tileX >> 3);
                    const wait = x === -8 ? 5 : Math.max(0, 5 - (tileX & 7));
                    // The leftmost object in a tile incurs the longest outstanding fetch.
                    const previousWait = this.tileFetchDelays[tile];
                    this.mode3Penalty += 6 + Math.max(0, wait - previousWait);
                    const firstPixel = Math.max(0, x);
                    if (colorHardware) {
                        if (this.lastFetchedSprite < 0 || io[address + 1] >= io[this.lineSprites[this.lastFetchedSprite] + 1]) {
                            this.lastFetchedSprite = sprite;
                        }
                        this.objFetchDelays[sprite] = 6;
                        this.pixelFetchDelays[firstPixel] += 6;
                    }
                    if (wait > previousWait) {
                        this.tileFetchDelays[tile] = wait;
                        if (colorHardware) {
                            if (previousWait) {
                                const previousSprite = this.tileFetchDelaySprite[tile];
                                const previousX = Math.max(0, io[this.lineSprites[previousSprite] + 1] - 8);
                                this.objFetchDelays[previousSprite] -= previousWait;
                                this.pixelFetchDelays[previousX] -= previousWait;
                            }
                            this.objFetchDelays[sprite] += wait;
                            this.pixelFetchDelays[firstPixel] += wait;
                            this.tileFetchDelaySprite[tile] = sprite;
                        }
                    }
                }
            }

            windowOutputPause(windowX) {
                // At WX=0 the window starts during fine scrolling. On CGB-D an
                // extra dot elapses before pixel output when fine scroll is nonzero.
                return WINDOW_FETCH_DOTS + (windowX === -7 && this.pixelTransferScroll !== 0 ? 1 : 0);
            }

            recordWindowControls(lcdc) {
                const io = this.mmu.memory;
                if (this.line < io[0xFF4A] || (!this.isCgbMode() && !(lcdc & 1))) return;
                const enabled = (lcdc & 0x20) !== 0;
                const x = io[0xFF4B] - 7;
                const previous = this.windowControlChanges.at(-1);
                if (enabled === (previous?.enabled ?? this.windowEnabledAtMode3Start) &&
                    x === (previous?.x ?? this.windowXAtMode3Start)) return;
                this.windowControlChanges.push({ dot: this.modeClock, x, enabled });
                this.buildWindowFetchPlan();
            }

            buildWindowFetchPlan() {
                this.updatePixelTransferDelays(false);
                const plan = this.windowFetchPlan;
                plan.length = 0;
                this.windowStarts.length = 0;
                const objDots = new Uint16Array(this.SCREEN_WIDTH + 9);
                const io = this.mmu.memory;
                for (let i = 0; i < this.spriteCount; i++) {
                    const rawX = io[this.lineSprites[i] + 1];
                    if (rawX < this.SCREEN_WIDTH + 8) objDots[rawX + 1] += this.objFetchDelays[i];
                }
                for (let i = 1; i < objDots.length; i++) objDots[i] += objDots[i - 1];
                const objDotsBefore = x => objDots[Math.max(0, x + 8)];

                const fineScroll = this.pixelTransferScroll;
                const changes = this.windowControlChanges;
                let wx = this.windowXAtMode3Start;
                let enabled = this.windowEnabledAtMode3Start;
                let fetchEnabled = enabled;
                let outputChange = 0;
                let fetchChange = 0;
                let activeWindowX = null;
                let windowY = this.windowLineCounter;
                let windowPause = 0;
                let nextTileX = -fineScroll;
                let column = 0;

                for (let x = -7; x < this.SCREEN_WIDTH; x++) {
                    const baseDot = 12 + fineScroll + x + windowPause;
                    const outputDot = baseDot + objDotsBefore(x);
                    while (outputChange < changes.length && changes[outputChange].dot <= outputDot) {
                        ({ x: wx, enabled } = changes[outputChange++]);
                    }

                    // A queued tile completes even if WIN_EN clears before its pixels reach the LCD.
                    const fetchX = activeWindowX === null ? x - 8 : Math.max(activeWindowX, x - 8);
                    let mapDot = baseDot - 8 + objDotsBefore(fetchX);
                    if (activeWindowX !== null && x === nextTileX) {
                        while (fetchChange < changes.length && changes[fetchChange].dot <= mapDot) {
                            fetchEnabled = changes[fetchChange++].enabled;
                        }
                        if (!fetchEnabled) {
                            activeWindowX = null;
                            column = (fineScroll + x) >> 3;
                        }
                    }

                    if (activeWindowX === null && enabled && x === wx) {
                        activeWindowX = x;
                        windowY = (this.windowLineCounter + this.windowStarts.length) & 0xFF;
                        this.windowStarts.push(x);
                        windowPause += WINDOW_FETCH_DOTS;
                        this.pixelFetchDelays[Math.max(0, x)] += this.windowOutputPause(x);
                        nextTileX = x;
                        column = 0;
                        mapDot = outputDot;
                    }

                    if (x === nextTileX) {
                        const previous = plan.at(-1);
                        if (previous) previous.end = x;
                        plan.push({ x, end: this.SCREEN_WIDTH, column, windowY: activeWindowX === null ? -1 : windowY, dot: mapDot + 3 });
                        nextTileX += 8;
                        column = (column + 1) & 31;
                    }
                }
                this.mode3Penalty += windowPause;
            }

            recordLcdcChanges(changed, value) {
                if (this.mode !== 3 || this.mmu.gameboy.hardwareMode === 'DMG') return;
                if (changed & 0x20) this.recordWindowControls(value);
                if (changed & 0x10) {
                    const unsigned = (value & 0x10) !== 0;
                    const previous = this.tileSelectChanges.at(-1)?.value ?? this.unsignedTilesAtMode3Start;
                    if (previous !== unsigned) this.tileSelectChanges.push({ dot: this.modeClock, value: unsigned });
                }
                if (changed & 0x48) {
                    const maps = value & 0x48;
                    const previous = this.tileMapChanges.at(-1)?.value ?? this.tileMapsAtMode3Start;
                    if (previous !== maps) this.tileMapChanges.push({ dot: this.modeClock, value: maps });
                }
                if (!this.spriteCount) return;
                if (changed & 0x02) {
                    const enabled = (value & 0x02) !== 0;
                    const previous = this.objEnableChanges.at(-1)?.value ?? this.objEnabledAtMode3Start;
                    if (previous !== enabled) this.objEnableChanges.push({ dot: this.modeClock, value: enabled });
                }
                if (changed & 0x04) {
                    const height = (value & 0x04) ? 16 : 8;
                    const previous = this.objSizeChanges.at(-1)?.value ?? this.objHeightAtMode3Start;
                    if (previous !== height) this.objSizeChanges.push({ dot: this.modeClock, value: height });
                }
            }

            scheduleObjFetches() {
                const io = this.mmu.memory;
                const order = [];
                for (let i = 0; i < this.spriteCount; i++) {
                    if (this.objFetchDelays[i]) order.push(i);
                }
                // Fetch in X order, keeping the OAM order for sprites at the same X.
                order.sort((a, b) => io[this.lineSprites[a] + 1] - io[this.lineSprites[b] + 1]);

                let fetchDelay = 0;
                let restart = 0;
                for (const i of order) {
                    const x = io[this.lineSprites[i] + 1] - 8;
                    fetchDelay += this.objFetchDelays[i];
                    while (restart < this.windowStarts.length && this.windowStarts[restart] <= x) restart++;
                    const windowFetches = this.windowControlChanges.length ? restart : Number(x >= this.pixelTransferWindowX);
                    const windowDelay = windowFetches * WINDOW_FETCH_DOTS;
                    this.objFirstPixelDots[i] = 12 + this.pixelTransferScroll + x + fetchDelay + windowDelay;
                }
                return order;
            }

            sampleObjFetchHeights(order) {
                this.objFetchHeights.fill(this.objHeightAtMode3Start);
                let height = this.objHeightAtMode3Start;
                let change = 0;
                for (const i of order) {
                    // LCDC.2 is sampled separately for the low and high tile bytes.
                    for (let plane = 0; plane < 2; plane++) {
                        const readDot = this.objFirstPixelDots[i] - 4 + plane * 2;
                        while (change < this.objSizeChanges.length && this.objSizeChanges[change].dot <= readDot) {
                            height = this.objSizeChanges[change++].value;
                        }
                        this.objFetchHeights[i * 2 + plane] = height;
                    }
                }
            }

            getObjTileAddress(tileId, row, height, yFlip) {
                const mask = height - 1;
                const tileRow = (row & mask) ^ (yFlip ? mask : 0);
                const firstTile = height === 16 ? tileId & 0xFE : tileId;
                return 0x8000 + firstTile * 16 + tileRow * 2;
            }

            readFetchedObjHigh(index) {
                const io = this.mmu.memory;
                const address = this.lineSprites[index];
                const attributes = io[address + 3];
                const row = this.line + 16 - io[address];
                const height = this.objSizeChanges.length ? this.objFetchHeights[index * 2 + 1] : this.objHeightAtMode3Start;
                const tileAddress = this.getObjTileAddress(io[address + 2], row, height, (attributes & 0x40) !== 0);
                const bank = this.isCgbMode() ? (attributes >> 3) & 1 : 0;
                return this.mmu.readVramBankByte(tileAddress + 1, bank);
            }

            getBgTileAddress(tileId, row, unsigned) {
                const signedId = tileId < 128 ? tileId : tileId - 256;
                return (unsigned ? 0x8000 + tileId * 16 : 0x9000 + signedId * 16) + row * 2;
            }

            sampleTileFetches(order, windowX) {
                const io = this.mmu.memory;
                const fineScroll = this.pixelTransferScroll;
                const colorMode = this.isCgbMode();
                const changes = this.tileSelectChanges;
                let unsigned = this.unsignedTilesAtMode3Start;
                let lastUnsignedHigh;
                let change = 0;
                let delayed = 0;
                let fetched = 0;
                let objDelay = 0;
                let maps = this.tileMapsAtMode3Start;
                let mapChange = 0;
                let coarseScroll = this.coarseScrollAtMode3Start;
                let verticalScroll = this.verticalScrollAtMode3Start;
                let scrollChange = 0;

                const advanceBus = dot => {
                    while (true) {
                        const edge = changes[change];
                        const objDot = fetched < order.length ? this.objFirstPixelDots[order[fetched]] - 2 : Infinity;
                        const edgeDot = edge?.dot ?? Infinity;
                        if (Math.min(objDot, edgeDot) >= dot) break;
                        if (objDot <= edgeDot) {
                            const high = this.readFetchedObjHigh(order[fetched++]);
                            this.tileSelectReadLatch = high;
                            if (unsigned) lastUnsignedHigh = high;
                        } else {
                            // Leaving the unsigned tileset preserves its last high byte,
                            // even if the change comes between fetches.
                            if (!edge.value && lastUnsignedHigh !== undefined) this.tileSelectReadLatch = lastUnsignedHigh;
                            unsigned = edge.value;
                            lastUnsignedHigh = undefined;
                            change++;
                        }
                    }
                };

                const delayBefore = x => {
                    while (delayed < order.length && io[this.lineSprites[order[delayed]] + 1] - 8 < x) {
                        objDelay += this.objFetchDelays[order[delayed++]];
                    }
                    return objDelay;
                };

                const sampleTile = (buffer, offset, column, windowY, lowReadDot, stopDot = Infinity) => {
                    // CGB-D samples BG coordinates with the tilemap address and uses that Y for both planes.
                    const mapDot = lowReadDot - 3;
                    while (mapChange < this.tileMapChanges.length && this.tileMapChanges[mapChange].dot <= mapDot) {
                        maps = this.tileMapChanges[mapChange++].value;
                    }
                    const window = windowY >= 0;
                    if (!window) {
                        while (scrollChange < this.backgroundScrollChanges.length && this.backgroundScrollChanges[scrollChange].dot <= mapDot) {
                            ({ column: coarseScroll, y: verticalScroll } = this.backgroundScrollChanges[scrollChange++]);
                        }
                        column = (column + coarseScroll) & 31;
                    }
                    const y = window ? windowY : (this.line + verticalScroll) & 0xFF;
                    const mapSelect = (maps & (window ? 0x40 : 0x08)) ? 0x9C00 : 0x9800;
                    const mapAddress = mapSelect + (y >> 3) * 32 + column;
                    const tileId = this.mmu.readVramBankByte(mapAddress, 0);
                    const attributes = colorMode ? this.mmu.readVramBankByte(mapAddress, 1) : 0;
                    const row = (y & 7) ^ ((attributes & 0x40) ? 7 : 0);
                    const bank = (attributes >> 3) & 1;

                    for (let plane = 0; plane < 2; plane++) {
                        const dot = lowReadDot + plane * 2;
                        if (dot >= stopDot) break;
                        advanceBus(dot);
                        const edge = changes[change];
                        const coincides = edge?.dot === dot;
                        if (coincides && edge.value) {
                            buffer[offset + plane] = this.tileSelectReadLatch;
                        } else if (coincides) {
                            // CGB-D retains the displaced high byte and reads the signed low plane.
                            if (plane === 1) {
                                const displaced = this.getBgTileAddress(tileId, row, true) + 1;
                                lastUnsignedHigh = this.mmu.readVramBankByte(displaced, bank);
                            }
                            buffer[offset + plane] = this.mmu.readVramBankByte(this.getBgTileAddress(tileId, row, false), bank);
                        } else {
                            const address = this.getBgTileAddress(tileId, row, unsigned) + plane;
                            const value = this.mmu.readVramBankByte(address, bank);
                            buffer[offset + plane] = value;
                            if (plane === 1 && unsigned) lastUnsignedHigh = value;
                        }
                    }
                    return attributes;
                };

                if (this.windowControlChanges.length) {
                    for (const tile of this.windowFetchPlan) {
                        tile.attributes = sampleTile(this.bgTileFetchBytes, 0, tile.column, tile.windowY, tile.dot);
                        tile.low = this.bgTileFetchBytes[0];
                        tile.high = this.bgTileFetchBytes[1];
                    }
                    advanceBus(Infinity);
                    return;
                }

                let windowTriggerDot = Infinity;
                if (windowX < this.SCREEN_WIDTH) {
                    windowTriggerDot = 12 + this.pixelTransferScroll + windowX;
                    for (const i of order) {
                        if (io[this.lineSprites[i] + 1] - 8 >= windowX) break;
                        windowTriggerDot += this.objFetchDelays[i];
                    }
                }

                for (let x = -fineScroll, tile = 0; x < this.SCREEN_WIDTH; x += 8, tile++) {
                    // Finish any prefetched background reads before the window takes over the FIFO.
                    const dot = 7 + fineScroll + x + delayBefore(Math.min(windowX, x - 8));
                    if (dot >= windowTriggerDot) break;
                    this.bgTileFetchAttributes[tile] = sampleTile(
                        this.bgTileFetchBytes, tile * 2, tile, -1, dot, windowTriggerDot,
                    );
                }

                if (windowX < this.SCREEN_WIDTH) {
                    const windowY = this.windowLineCounter;
                    for (let x = windowX, column = 0; x < this.SCREEN_WIDTH; x += 8, column++) {
                        // The restarted FIFO takes six dots from its first low read to its second.
                        // Subsequent tiles use the normal eight-dot fetch cadence.
                        const delay = delayBefore(Math.max(windowX, x - 8));
                        const dot = this.pixelTransferScroll + x + (column === 0 ? 15 : 13) + delay;
                        this.windowTileFetchAttributes[column] = sampleTile(
                            this.windowTileFetchBytes, column * 2, column, windowY, dot,
                        );
                    }
                }
                advanceBus(Infinity);
            }

            recordDmgPalette(address, value, dot = this.modeClock) {
                if (this.mode !== 3 || this.mmu.gameboy.hardwareMode !== 'CGB-DMG') return;
                const { changes, startValue } = this.dmgPalettes[address - 0xFF47];
                const previous = changes.at(-1)?.value ?? startValue;
                if (previous !== value) changes.push({ dot, value });
            }

            sampleDmgPalette(address) {
                const { changes, startValue, pixels } = this.dmgPalettes[address - 0xFF47];
                if (!changes.length) return null;
                this.samplePixelRegister(changes, startValue, pixels);
                return pixels;
            }

            samplePixelRegister(changes, value, pixels) {
                let dot = 12 + this.pixelTransferScroll;
                let change = 0;
                for (let x = 0; x < this.SCREEN_WIDTH; x++, dot++) {
                    dot += this.pixelFetchDelays[x];
                    while (change < changes.length && changes[change].dot <= dot) {
                        value = changes[change++].value;
                    }
                    pixels[x] = value;
                }
            }

            vramReadBlocked() {
                return this.mode === 3 || (this.mode === 2 && this.modeClock >= 76 && !this.isCgbMode());
            }

            oamReadBlocked() {
                return this.mode === 2 || this.mode === 3 || (this.lineEnding && this.line < 143);
            }

            oamWriteBlocked() {
                if (this.mode === 2) return this.isCgbMode() || this.modeClock < 76;
                return this.mode === 3 ||
                    (this.lineEnding && this.line < 143 && this.isCgbMode() && !this.mmu.gameboy.doubleSpeed);
            }

            updateStat() {
                const io = this.mmu.memory;
                const lcdOn = (io[0xFF40] & 0x80) !== 0;
                const stat = io[0xFF41];
                let ly = this.line;
                if (this.line === 153 && this.modeClock >= 4) ly = 0;
                if (this.lineEnding) ly++;
                // LCD off latches the comparison bit. At a visible line boundary it briefly clears.
                const coincidence = lcdOn ? (!this.lineEnding && ly === io[0xFF45]) : (stat & 4) !== 0;
                io[0xFF44] = ly;
                io[0xFF41] = 0x80 | (stat & 0x78) | (coincidence ? 4 : 0) | this.mode;

                let irqMode = this.mode;
                if (this.lineEnding && (this.line < 143 || this.isCgbMode())) irqMode = 2;
                if (this.mode === 3 && this.modeClock >= 168 + this.mode3Penalty) irqMode = 0;
                const modeIrq = lcdOn && !this.lcdStarting && irqMode < 3 && (stat & (8 << irqMode)) !== 0;
                const vblankOamIrq = this.mode === 1 && this.line === 144 && this.modeClock < 4 && !this.isCgbMode() && (stat & 0x20) !== 0;
                const statLine = modeIrq || vblankOamIrq || (coincidence && (stat & 0x40) !== 0);
                if (lcdOn && statLine && !this.statLine) io[0xFF0F] |= 2;
                this.statLine = statLine;
            }

            step(cycles) {
                const io = this.mmu.memory;
                if ((io[0xFF40] & 0x80) === 0) return;

                // At LCD power-on, the first transfer starts between CPU samples at dots 76 and 80.
                const modeDuration = this.lcdStarting ? 77 :
                    this.mode === 0 ? 204 - this.mode3Penalty : this.mode === 1 ? 456 :
                    this.mode === 2 ? 80 : 172 + this.mode3Penalty;
                const oldClock = this.modeClock;
                this.modeClock += cycles;
                // LY and the OAM interrupt move ahead of the mode bits in the last M-cycle.
                if (this.mode === 0 && !this.lcdStarting && !this.lineEnding && this.modeClock >= modeDuration - 4) {
                    this.lineEnding = true;
                    this.updateStat();
                }
                // HBlank IRQ leads the accessible HBlank window. Line 144 drops its OAM
                // pulse after four dots, and LY on line 153 reads zero from dot four.
                if (this.mode === 3 && oldClock < modeDuration - 4 && this.modeClock >= modeDuration - 4) {
                    this.updateStat();
                }
                if ((this.line === 144 || this.line === 153) && oldClock < 4 && this.modeClock >= 4) {
                    this.updateStat();
                }
                if (this.modeClock < modeDuration) return;

                const remaining = this.modeClock - modeDuration;
                this.modeClock = 0;
                this.lineEnding = false;
                if (this.lcdStarting || this.mode === 2) {
                    this.preparePixelTransfer();
                    this.lcdStarting = false;
                    this.mode = 3;
                } else if (this.mode === 3) {
                    this.mode = 0;
                    this.renderScanline();
                    this.mmu.startHblankDma();
                } else {
                    this.line++;
                    if (this.line === this.SCREEN_HEIGHT) {
                        this.mode = 1;
                        this.windowLineCounter = 0;
                        if (!this.blankFirstFrame) this.renderFrame();
                        this.blankFirstFrame = false;
                        io[0xFF0F] |= 1;
                    } else if (this.line > 153) {
                        this.line = 0;
                        this.mode = 2;
                    } else if (this.line < this.SCREEN_HEIGHT) {
                        this.mode = 2;
                    }
                }
                this.updateStat();
                if (remaining > 0) this.step(remaining);
            }

            renderScanline() {
                const lcdc = this.mmu.readByte(0xFF40);
                const paletteByPixel = this.sampleDmgPalette(0xFF47);
                const windowX = this.getWindowX(lcdc);
                const timedWindow = this.windowControlChanges.length > 0;
                const timedMap = this.tileMapChanges.length > 0 && (windowX < this.SCREEN_WIDTH ||
                    this.tileMapChanges.some(({ value }) => ((value ^ this.tileMapsAtMode3Start) & 0x08) !== 0));
                const timedTiles = timedWindow || this.tileSelectChanges.length > 0 || timedMap || this.backgroundScrollChanges.length > 0;
                const timedHeight = this.objSizeChanges.length > 0;
                const order = timedTiles || timedHeight ? this.scheduleObjFetches() : null;
                if (timedHeight) this.sampleObjFetchHeights(order);
                if (timedTiles) {
                    this.sampleTileFetches(order, windowX);
                } else if (this.lastFetchedSprite >= 0) {
                    this.tileSelectReadLatch = this.readFetchedObjHigh(this.lastFetchedSprite);
                }

                if (!this.isCgbMode() && (lcdc & 0x01) === 0) {
                     for (let x = 0; x < this.SCREEN_WIDTH; x++) {
                        const bufferIndex = (this.line * this.SCREEN_WIDTH + x) * 4;
                        this.screenData.data[bufferIndex] = this.palette[0][0];
                        this.screenData.data[bufferIndex + 1] = this.palette[0][1];
                        this.screenData.data[bufferIndex + 2] = this.palette[0][2];
                        this.screenData.data[bufferIndex + 3] = 255;
                        this.bgLineBuffer[x] = 0;
                        this.bgPriorityBuffer[x] = 0;
                     }
                } else if (timedWindow) {
                    this.renderWindowFetchPlan(paletteByPixel);
                } else {
                    this.renderBackground(lcdc, paletteByPixel, timedTiles ? this.bgTileFetchBytes : null, windowX);
                }

                if (timedWindow) {
                    this.windowLineCounter = (this.windowLineCounter + this.windowStarts.length) & 0xFF;
                } else if (windowX <= this.SCREEN_WIDTH) {
                    this.renderWindow(lcdc, paletteByPixel, windowX, timedTiles ? this.windowTileFetchBytes : null);
                }
                if (this.objEnableChanges.length) {
                    this.samplePixelRegister(this.objEnableChanges, this.objEnabledAtMode3Start, this.objPixelVisible);
                    this.renderSprites(lcdc, this.objPixelVisible);
                } else if ((lcdc & 0x02) !== 0) {
                    this.renderSprites(lcdc);
                }
            }

            renderWindowFetchPlan(paletteByPixel) {
                const bgp = this.mmu.readByte(0xFF47);
                for (const tile of this.windowFetchPlan) {
                    const attributes = this.decodeBackgroundTileAttributes(tile.attributes);
                    for (let x = Math.max(0, tile.x); x < tile.end; x++) {
                        const tileX = x - tile.x;
                        const bit = attributes.xFlip ? tileX : 7 - tileX;
                        const colorId = (((tile.high >> bit) & 1) << 1) | ((tile.low >> bit) & 1);
                        this.bgLineBuffer[x] = colorId;
                        this.bgPriorityBuffer[x] = attributes.bgPriority ? 1 : 0;
                        const color = this.getBackgroundColor(colorId, attributes, paletteByPixel ? paletteByPixel[x] : bgp);
                        const index = (this.line * this.SCREEN_WIDTH + x) * 4;
                        this.screenData.data[index] = color[0];
                        this.screenData.data[index + 1] = color[1];
                        this.screenData.data[index + 2] = color[2];
                        this.screenData.data[index + 3] = 255;
                    }
                }
            }

            renderBackground(lcdc, paletteByPixel, tileBytes, windowX) {
                const scy = this.mmu.readByte(0xFF42);
                const scx = this.getBackgroundScrollX();
                const bgp = this.mmu.readByte(0xFF47);

                const unsigned = (lcdc & 0x10) !== 0;
                const tileMapSelect = (lcdc & 0x08) ? 0x9C00 : 0x9800;

                const y = (this.line + scy) & 0xFF;
                const tileRow = Math.floor(y / 8);
                const tileY = y % 8;

                const end = tileBytes ? Math.min(windowX, this.SCREEN_WIDTH) : this.SCREEN_WIDTH;
                for (let x = 0; x < end; x++) {
                    const mapX = (x + scx) & 0xFF;
                    const tileCol = Math.floor(mapX / 8);
                    const tileX = mapX % 8;

                    let byte1, byte2, tileAttributes;
                    if (tileBytes) {
                        const tile = (x + (scx & 7)) >> 3;
                        const offset = tile * 2;
                        tileAttributes = this.decodeBackgroundTileAttributes(this.bgTileFetchAttributes[tile]);
                        byte1 = tileBytes[offset];
                        byte2 = tileBytes[offset + 1];
                    } else {
                        const tileMapIndex = tileRow * 32 + tileCol;
                        tileAttributes = this.getBackgroundTileAttributes(tileMapSelect, tileMapIndex);
                        const tileId = this.readBackgroundTileId(tileMapSelect, tileMapIndex);
                        const row = tileAttributes.yFlip ? 7 - tileY : tileY;
                        const address = this.getBgTileAddress(tileId, row, unsigned);
                        ({ byte1, byte2 } = this.readTilePixelBytes(address, tileAttributes.vramBank));
                    }

                    const pixelBitIndex = tileAttributes.xFlip ? tileX : 7 - tileX;
                    const bit1 = (byte1 >> pixelBitIndex) & 1;
                    const bit2 = (byte2 >> pixelBitIndex) & 1;
                    const colorId = (bit2 << 1) | bit1;

                    this.bgLineBuffer[x] = colorId;
                    this.bgPriorityBuffer[x] = tileAttributes.bgPriority ? 1 : 0;

                    const color = this.getBackgroundColor(colorId, tileAttributes, paletteByPixel ? paletteByPixel[x] : bgp);

                    const bufferIndex = (this.line * this.SCREEN_WIDTH + x) * 4;
                    this.screenData.data[bufferIndex] = color[0];
                    this.screenData.data[bufferIndex + 1] = color[1];
                    this.screenData.data[bufferIndex + 2] = color[2];
                    this.screenData.data[bufferIndex + 3] = 255;
                }
            }

            renderWindow(lcdc, paletteByPixel, wx, tileBytes) {
                const bgp = this.mmu.readByte(0xFF47);
                const unsigned = (lcdc & 0x10) !== 0;
                const tileMapSelect = (lcdc & 0x40) ? 0x9C00 : 0x9800;

                const y = this.windowLineCounter;
                const tileRow = Math.floor(y / 8);
                const tileY = y % 8;

                for (let x = Math.max(wx, 0); x < this.SCREEN_WIDTH; x++) {
                    const mapX = x - wx;
                    const tileCol = Math.floor(mapX / 8);
                    const tileX = mapX % 8;

                    const tileMapIndex = tileRow * 32 + tileCol;
                    const tileAttributes = tileBytes
                        ? this.decodeBackgroundTileAttributes(this.windowTileFetchAttributes[tileCol])
                        : this.getBackgroundTileAttributes(tileMapSelect, tileMapIndex);
                    const pixelBitIndex = tileAttributes.xFlip ? tileX : 7 - tileX;

                    let byte1, byte2;
                    if (tileBytes) {
                        byte1 = tileBytes[tileCol * 2];
                        byte2 = tileBytes[tileCol * 2 + 1];
                    } else {
                        const tileId = this.readBackgroundTileId(tileMapSelect, tileMapIndex);
                        const row = tileAttributes.yFlip ? 7 - tileY : tileY;
                        const address = this.getBgTileAddress(tileId, row, unsigned);
                        ({ byte1, byte2 } = this.readTilePixelBytes(address, tileAttributes.vramBank));
                    }

                    const bit1 = (byte1 >> pixelBitIndex) & 1;
                    const bit2 = (byte2 >> pixelBitIndex) & 1;
                    const colorId = (bit2 << 1) | bit1;

                    this.bgLineBuffer[x] = colorId;
                    this.bgPriorityBuffer[x] = tileAttributes.bgPriority ? 1 : 0;

                    const color = this.getBackgroundColor(colorId, tileAttributes, paletteByPixel ? paletteByPixel[x] : bgp);

                    const bufferIndex = (this.line * this.SCREEN_WIDTH + x) * 4;
                    this.screenData.data[bufferIndex] = color[0];
                    this.screenData.data[bufferIndex + 1] = color[1];
                    this.screenData.data[bufferIndex + 2] = color[2];
                    this.screenData.data[bufferIndex + 3] = 255;
                }

                this.windowLineCounter = (this.windowLineCounter + 1) & 0xFF;
            }

            renderSprites(lcdc, visibility = null) {
                if (!this.spriteCount) return;
                const spriteHeight = (lcdc & 0x04) ? 16 : 8;
                const io = this.mmu.memory;
                const cgbMode = this.isCgbMode();
                const bgPriorityEnabled = !cgbMode || (lcdc & 0x01) !== 0;
                const obp0ByPixel = this.sampleDmgPalette(0xFF48);
                const obp1ByPixel = this.sampleDmgPalette(0xFF49);
                const timedHeight = this.objSizeChanges.length > 0;
                if (cgbMode) this.objPixelClaimed.fill(0);

                for (let i = 0; i < this.spriteCount; i++) {
                    const address = this.lineSprites[i];
                    const xPos = io[address + 1] - 8;
                    if (xPos >= this.SCREEN_WIDTH || xPos === -8) continue;
                    const yPos = io[address] - 16;
                    const tileId = io[address + 2];
                    const attributes = io[address + 3];

                    const bgPriority = (attributes & 0x80);
                    const usesObp1 = (attributes & 0x10) !== 0;
                    const paletteReg = this.mmu.readByte(usesObp1 ? 0xFF49 : 0xFF48);
                    const paletteByPixel = usesObp1 ? obp1ByPixel : obp0ByPixel;
                    const yFlip = (attributes & 0x40);
                    const xFlip = (attributes & 0x20);
                    const vramBank = cgbMode ? ((attributes >> 3) & 0x01) : 0;

                    const row = this.line - yPos;
                    const lowHeight = timedHeight ? this.objFetchHeights[i * 2] : spriteHeight;
                    const highHeight = timedHeight ? this.objFetchHeights[i * 2 + 1] : spriteHeight;
                    const lowAddress = this.getObjTileAddress(tileId, row, lowHeight, yFlip);
                    const highAddress = highHeight === lowHeight ? lowAddress : this.getObjTileAddress(tileId, row, highHeight, yFlip);
                    const byte1 = this.mmu.readVramBankByte(lowAddress, vramBank);
                    const byte2 = this.mmu.readVramBankByte(highAddress + 1, vramBank);

                    for (let x = 0; x < 8; x++) {
                        const screenX = xPos + x;
                        if (screenX < 0 || screenX >= this.SCREEN_WIDTH) continue;
                        if (visibility && !visibility[screenX]) continue;
                        if (cgbMode && this.objPixelClaimed[screenX]) continue;

                        const pixelBit = xFlip ? x : 7 - x;
                        const bit1 = (byte1 >> pixelBit) & 1;
                        const bit2 = (byte2 >> pixelBit) & 1;
                        const colorId = (bit2 << 1) | bit1;
                        if (colorId === 0) continue;

                        // CGB selects the first opaque OAM pixel before comparing it with the background.
                        if (cgbMode) this.objPixelClaimed[screenX] = 1;
                        if (bgPriorityEnabled && this.bgLineBuffer[screenX] !== 0 &&
                            (bgPriority || (cgbMode && this.bgPriorityBuffer[screenX]))) continue;

                        const color = this.getSpriteColor(colorId, attributes, paletteByPixel ? paletteByPixel[screenX] : paletteReg);

                        const bufferIndex = (this.line * this.SCREEN_WIDTH + screenX) * 4;
                        this.screenData.data[bufferIndex] = color[0];
                        this.screenData.data[bufferIndex + 1] = color[1];
                        this.screenData.data[bufferIndex + 2] = color[2];
                        this.screenData.data[bufferIndex + 3] = 255;
                    }
                }
            }


            renderFrame() {
                this.ctx.putImageData(this.screenData, 0, 0);
            }
        }

        // --- APU Helper classes ---

        class Envelope {
            constructor() {
                this.volume = 0;
                this.initialVolume = 0;
                this.direction = 0; // 1 = increase, 0 = decrease
                this.period = 0;
                this.timer = 0;
                this.locked = false;
                this.clockPending = false;
                this.lockOnClock = false;
            }

            get dacEnabled() {
                return this.initialVolume !== 0 || this.direction !== 0;
            }

            configure(value, applyGlitch = false) {
                const direction = (value >> 3) & 1;
                const period = value & 7;
                if (applyGlitch && (value & 0xF8)) {
                    this.applyVolumeWrite(direction, period);
                }
                this.initialVolume = value >> 4;
                this.direction = direction;
                this.period = period;
            }

            applyVolumeWrite(direction, period) {
                // CGB-D/E envelope writes can invert or clock the live four-bit volume counter.
                if (this.clockPending) this.timer = period;
                const startsEnvelope = this.period === 0 && period !== 0;
                const writesFixedIncrease = this.period === 0 && period === 0 && direction && this.direction;
                let tick = !this.locked && (startsEnvelope || writesFixedIncrease);
                if (direction !== this.direction) {
                    if (direction) {
                        const inversion = this.period === 0 && !this.locked ? 15 : 14;
                        this.volume = (inversion - this.volume) & 0xF;
                        tick = false;
                    } else {
                        this.volume = (-this.volume) & 0xF;
                    }
                }
                if (tick) {
                    this.volume = (this.volume + (direction ? 1 : -1)) & 0xF;
                } else if (period === 0 && this.clockPending) {
                    this.clockPending = false;
                    this.locked ||= this.lockOnClock;
                }
            }

            step() {
                if (this.period === 0) return;
                this.timer--;
                if (this.timer <= 0) {
                    this.timer = this.period;
                    if (this.direction === 1 && this.volume < 15) {
                        this.volume++;
                    } else if (this.direction === 0 && this.volume > 0) {
                        this.volume--;
                    }
                }
            }

            reload() {
                if (this.timer !== 0 || this.period === 0 || this.clockPending) return;
                this.timer = this.period;
                this.clockPending = true;
                this.lockOnClock = this.volume === (this.direction ? 15 : 0);
            }

            clockDivider(decrement) {
                if (decrement && !this.clockPending) this.timer = (this.timer - 1) & 7;
                if (!this.clockPending) return;
                this.clockPending = false;
                this.locked ||= this.lockOnClock;
                if (!this.locked && this.period !== 0) {
                    this.volume = (this.volume + (this.direction ? 1 : -1)) & 0xF;
                }
            }

            trigger() {
                this.volume = this.initialVolume;
                this.timer = this.period;
                this.locked = false;
                this.clockPending = false;
            }
        }

        const PULSE_DUTIES = [
            [0, 0, 0, 0, 0, 0, 0, 1], // 12.5%
            [1, 0, 0, 0, 0, 0, 0, 1], // 25%
            [1, 0, 0, 0, 0, 1, 1, 1], // 50%
            [0, 1, 1, 1, 1, 1, 1, 0], // 75%
        ];

        class PulseChannel {
             constructor(apu) {
                this.apu = apu;
                this.enabled = false;

                this.duty = 0;
                this.dutyStep = 0;
                this.dutyOutput = 0;

                this.lengthCounter = 0;
                this.lengthEnabled = false;

                this.freq = 0;
                this.freqTimer = 0;
                this.reloadPeriod = 0;

                this.envelope = new Envelope();
            }

            get samplePeriod() {
                return (2048 - this.freq) * 4;
            }

            writeEnvelope(value) {
                const applyGlitch = this.enabled && this.apu.mmu.gameboy.hardwareMode !== 'DMG';
                this.envelope.configure(value, applyGlitch);
                if (!this.envelope.dacEnabled) this.enabled = false;
            }

            step(cycles) {
                if (!this.enabled && this.apu.mmu.gameboy.hardwareMode !== 'DMG') return;
                this.freqTimer -= cycles;
                if (this.freqTimer > 0) return;

                this.reloadPeriod = this.samplePeriod;
                while (this.freqTimer <= 0) {
                    this.freqTimer += this.reloadPeriod;
                    this.dutyStep = (this.dutyStep + 1) % 8;
                    // NR11/NR21 writes change the duty used at the next frequency tick.
                    this.dutyOutput = PULSE_DUTIES[this.duty][this.dutyStep];
                }
            }

            writeFrequency(value, high = false) {
                const previous = this.freq;
                this.freq = high ? (previous & 0xFF) | ((value & 7) << 8) : (previous & 0x700) | value;

                if (!this.enabled || !this.reloadPeriod || (high && (value & 0x80)) ||
                    this.apu.mmu.gameboy.hardwareMode === 'DMG') return;

                const dotsSinceReload = this.reloadPeriod - this.freqTimer;
                // Near a reload, this CGB-D/E high-bit transition repeats one duty position.
                // Keep the output latch until the oscillator produces the next sample.
                if (high && previous >= 0x700 && this.freq < 0x700 && dotsSinceReload <= 2) {
                    this.dutyStep = (this.dutyStep - 1) & 7;
                }
                // An exact-reload write changes the divider value before the new interval starts.
                if (dotsSinceReload === 0) {
                    this.reloadFrequencyTimer();
                }
            }

            reloadFrequencyTimer() {
                this.reloadPeriod = this.samplePeriod;
                this.freqTimer = this.reloadPeriod;
            }

            getDigitalSample() {
                return this.dutyOutput * this.envelope.volume;
            }

            getSample() {
                if (!this.enabled || this.lengthCounter === 0) return 0;
                return (2 * this.getDigitalSample() - this.envelope.volume) / 15;
            }

            trigger() {
                const wasEnabled = this.enabled;
                if (!wasEnabled) this.dutyOutput = 0;
                this.enabled = this.envelope.dacEnabled;
                if (this.lengthCounter === 0) {
                    this.lengthCounter = 64;
                }
                this.reloadPeriod = 0;
                this.freqTimer = this.samplePeriod;
                if (this.apu.mmu.gameboy.hardwareMode !== 'DMG') {
                    // CGB-D/E aligns the pulse trigger delay to the 1 MHz duty clock.
                    // An already running channel starts one duty-clock tick sooner.
                    this.freqTimer += (wasEnabled ? 4 : 8) + (this.apu.clockPhase & 2);
                }
                this.envelope.trigger();
            }

            clockLength() {
                if (this.lengthEnabled && this.lengthCounter > 0) {
                    this.lengthCounter--;
                    if (this.lengthCounter === 0) {
                        this.enabled = false;
                    }
                }
            }

            clockEnvelope() {
                this.envelope.step();
            }
        }

        class Channel1 extends PulseChannel {
            constructor(apu) {
                super(apu);
                this.sweepPeriod = 0;
                this.sweepTimer = 0;
                this.sweepShift = 0;
                this.sweepDirection = 0; // 1 = decrease, 0 = increase
                this.sweepEnabled = false;
                this.sweepShadow = 0;
                this.sweepNegated = false;
                this.sweepOverflowDelay = 0;
                this.sweepRestartHold = 0;
                this.unshiftedSweepAddend = null;
            }

            step(cycles) {
                if (this.sweepRestartHold) {
                    this.sweepRestartHold = Math.max(0, this.sweepRestartHold - cycles);
                }
                // A zero shift pauses an in-flight shifted calculation.
                if (!this.sweepOverflowDelay || (!this.sweepShift && this.unshiftedSweepAddend === null)) {
                    super.step(cycles);
                    return;
                }

                const elapsed = Math.min(cycles, this.sweepOverflowDelay);
                super.step(elapsed);
                this.sweepOverflowDelay -= elapsed;
                if (this.sweepOverflowDelay === 0) {
                    if (this.unshiftedSweepAddend === null) {
                        this.calculateSweepFrequency();
                    } else {
                        this.sweepShadow = this.freq;
                        this.calculateSweepFrequency(this.unshiftedSweepAddend);
                        this.unshiftedSweepAddend = null;
                    }
                }
                if (elapsed < cycles) super.step(cycles - elapsed);
            }

            writeSweep(value) {
                const direction = (value >> 3) & 1;
                if (this.sweepDirection && !direction && this.sweepNegated) this.enabled = false;
                this.sweepPeriod = (value >> 4) & 7;
                this.sweepDirection = direction;
                this.sweepShift = value & 7;
            }

            calculateSweepFrequency(delta = this.sweepShadow >> this.sweepShift) {
                if (this.sweepDirection) {
                    this.sweepNegated = true;
                    return this.sweepShadow - delta;
                }
                const next = this.sweepShadow + delta;
                if (next > 0x7ff) this.enabled = false;
                return next;
            }

            trigger() {
                const restartingSweep = this.enabled && this.sweepOverflowDelay > 0 &&
                    this.unshiftedSweepAddend === null;
                super.trigger();
                this.sweepOverflowDelay = 0;
                this.sweepRestartHold = 0;
                this.unshiftedSweepAddend = null;
                this.sweepShadow = this.freq;
                this.sweepNegated = false;
                this.sweepTimer = this.sweepPeriod || 8;
                this.sweepEnabled = this.sweepPeriod > 0 || this.sweepShift > 0;
                if (this.sweepShift) {
                    if (restartingSweep && !this.sweepDirection) {
                        // Restarting the CGB overflow check needs two setup ticks.
                        this.sweepOverflowDelay = (this.sweepShift + 2) * 4;
                    } else {
                        this.calculateSweepFrequency();
                    }
                } else if (this.sweepEnabled && this.apu.mmu.gameboy.hardwareMode !== 'DMG') {
                    const machineCycle = this.apu.mmu.gameboy.doubleSpeed ? 2 : 4;
                    // The CGB-E restart holds the zero addend across the next sweep clock.
                    // The divider edge is dispatched at the end of the machine cycle.
                    this.sweepRestartHold = 6 + (this.apu.clockPhase & 2) + machineCycle;
                }
            }

            clockSweep() {
                if (!this.sweepEnabled) return;
                this.sweepTimer--;
                if (this.sweepTimer > 0) return;
                this.sweepTimer = this.sweepPeriod || 8;
                if (this.sweepPeriod === 0) return;

                const cgb = this.apu.mmu.gameboy.hardwareMode !== 'DMG';
                if (cgb && !this.sweepShift) {
                    // Shift zero still takes one setup tick to check for overflow.
                    this.unshiftedSweepAddend = this.sweepRestartHold ? 0 : this.freq;
                    this.sweepOverflowDelay = 4;
                    return;
                }

                const next = this.calculateSweepFrequency();
                if (next <= 0x7ff && this.sweepShift > 0) {
                    this.sweepShadow = next;
                    this.freq = next;
                    if (!cgb) {
                        this.calculateSweepFrequency();
                    } else {
                        if (this.reloadPeriod && this.freqTimer === this.reloadPeriod) {
                            this.reloadFrequencyTimer();
                        }
                        // On CGB-D/E the next overflow check takes one reload tick
                        // plus one 1 MHz tick per shift bit.
                        this.sweepOverflowDelay = (this.sweepShift + 1) * 4;
                    }
                }
            }
        }

        class Channel2 extends PulseChannel {
             constructor(apu) {
                super(apu);
             }
        }

        class WaveChannel {
            constructor(apu) {
                this.apu = apu;
                this.enabled = false;
                this.dacEnabled = false;

                this.lengthCounter = 0;
                this.lengthEnabled = false;

                this.level = 0;
                this.freq = 0;
                this.freqTimer = 0;

                this.position = 0;
                this.sampleByte = 0;
                this.accessWindow = 0;
            }

            step(cycles) {
                if (!this.enabled) return;
                this.freqTimer -= cycles;
                if (this.freqTimer > 0) {
                    this.accessWindow = Math.max(0, this.accessWindow - cycles);
                    return;
                }
                const period = (2048 - this.freq) * 2;
                const ticks = 1 + Math.floor(-this.freqTimer / period);
                this.freqTimer += ticks * period;
                this.position = (this.position + ticks) & 31;
                this.sampleByte = this.apu.wavePattern[this.position >> 1];
                // One APU clock (two dots) starting at the most recent wave RAM fetch.
                this.accessWindow = Math.max(0, 2 - (period - this.freqTimer));
            }

            waveRamIndex(address) {
                if (!this.enabled) return address - 0xFF30;
                if (this.apu.mmu.gameboy.hardwareMode === 'DMG' && this.accessWindow === 0) return -1;
                return this.position >> 1;
            }

            getDigitalSample() {
                const sample = (this.position & 1) ? (this.sampleByte & 15) : (this.sampleByte >> 4);
                return this.level === 0 ? 0 : sample >> (this.level - 1);
            }

            getSample() {
                if (!this.enabled || !this.dacEnabled || this.lengthCounter === 0) return 0;
                return this.getDigitalSample() / 7.5 - 1;
            }

            corruptWaveRam() {
                const ram = this.apu.wavePattern;
                const nextByte = ((this.position + 1) & 31) >> 1;
                if (nextByte < 4) {
                    ram[0] = ram[nextByte];
                } else {
                    const start = nextByte & ~3;
                    ram.copyWithin(0, start, start + 4);
                }
            }

            trigger() {
                // Retriggering in the APU clock before a fetch resets the address while RAM is selected.
                if (this.enabled && this.freqTimer <= 2) {
                    if (this.apu.mmu.gameboy.hardwareMode === 'DMG') this.corruptWaveRam();
                    this.sampleByte = this.apu.wavePattern[0];
                }
                this.enabled = this.dacEnabled;
                if (this.lengthCounter === 0) {
                    this.lengthCounter = 256;
                }
                // Trigger holds the latched byte until the first fetch (sample 1).
                this.freqTimer = (2048 - this.freq) * 2 + 6;
                this.position = 0;
                this.accessWindow = 0;
            }

            clockLength() {
                if (this.lengthEnabled && this.lengthCounter > 0) {
                    this.lengthCounter--;
                    if (this.lengthCounter === 0) {
                        this.enabled = false;
                    }
                }
            }
        }

        class NoiseChannel {
            constructor(apu) {
                this.apu = apu;
                this.enabled = false;

                this.lengthCounter = 0;
                this.lengthEnabled = false;

                this.envelope = new Envelope();

                this.freqTimer = 0;
                this.frequencyCounter = 0;
                this.counterRunning = false;
                this.prescalerReloaded = false;
                this.lfsr = 0x7FFF;
                this.lfsrWidth = 0; // 0=15bit, 1=7bit
                this.clockShift = 0;
                this.dividingRatio = 0;
            }

            get prescalerPeriod() {
                return this.dividingRatio === 0 ? 4 : this.dividingRatio * 8;
            }

            step(cycles) {
                const cgb = this.apu.mmu.gameboy.hardwareMode !== 'DMG';
                if (cgb && !this.counterRunning) return;
                this.freqTimer -= cycles;
                if (this.freqTimer > 0) {
                    this.prescalerReloaded = false;
                    return;
                }

                const period = cgb ? this.prescalerPeriod : this.prescalerPeriod << (this.clockShift + 1);
                const tap = 1 << this.clockShift;
                while (this.freqTimer <= 0) {
                    this.freqTimer += period;
                    if (cgb) {
                        // The prescaler feeds a 14-bit counter. Only a rising tap clocks the LFSR.
                        const previous = this.frequencyCounter;
                        this.frequencyCounter = (previous + 1) & 0x3FFF;
                        if (!this.enabled || (previous & tap) || !(this.frequencyCounter & tap)) continue;
                    }

                    const xorBit = (this.lfsr & 1) ^ ((this.lfsr >> 1) & 1);
                    this.lfsr = this.lfsr >> 1;
                    this.lfsr |= (xorBit << 14);

                    if (this.lfsrWidth) {
                        this.lfsr &= ~(1 << 6);
                        this.lfsr |= (xorBit << 6);
                    }
                }
                this.prescalerReloaded = cgb && this.freqTimer === period;
            }

            writeClockControl(value) {
                this.clockShift = value >> 4;
                this.lfsrWidth = (value >> 3) & 1;
                this.dividingRatio = value & 7;

                // A CGB-D/E write at the prescaler reload uses the new divisor immediately.
                // Between reloads the pending interval runs to completion.
                if (this.prescalerReloaded) {
                    const phase = this.apu.clockPhase >>> 1;
                    const alignment = this.dividingRatio === 0 ? 0 : 2 * ((2 - phase) & 3);
                    this.freqTimer = this.prescalerPeriod + alignment;
                }
            }

            getDigitalSample() {
                return (~this.lfsr & 1) * this.envelope.volume;
            }

            getSample() {
                if (!this.enabled || this.lengthCounter === 0) return 0;
                return (2 * this.getDigitalSample() - this.envelope.volume) / 15;
            }

            trigger() {
                this.enabled = this.envelope.dacEnabled;
                if (this.apu.mmu.gameboy.hardwareMode !== 'DMG') {
                    // CGB-D/E aligns the first prescaler tick to the APU's 2 MHz clock phase.
                    const phase = this.apu.clockPhase >>> 1;
                    this.counterRunning = true;
                    this.prescalerReloaded = false;
                    if (this.dividingRatio === 0) {
                        this.freqTimer = 12 + 2 * (phase & 1);
                    } else if (this.dividingRatio === 1) {
                        this.freqTimer = 16 + 2 * ((2 - phase) & 3);
                    } else {
                        this.freqTimer = this.prescalerPeriod + 4 + 2 * (-phase & 3);
                    }
                }
                if (this.lengthCounter === 0) {
                    this.lengthCounter = 64;
                }
                this.lfsr = 0x7FFF;
                this.envelope.trigger();
            }

            clockLength() {
                if (this.lengthEnabled && this.lengthCounter > 0) {
                    this.lengthCounter--;
                    if (this.lengthCounter === 0) {
                        this.enabled = false;
                    }
                }
            }

            clockEnvelope() {
                this.envelope.step();
            }
        }


        // --- Audio Processing Unit (APU) ---
        class APU {
            constructor(mmu) {
                this.mmu = mmu;
                this.enabled = true;
                this.audioCtx = null;
                this.gainNode = null;
                this.scriptNode = null;
                this.sampleBuffer = null;
                this.sampleRead = 0;
                this.samplesQueued = 0;

                this.volume = 0.1;
                this.isMuted = true;

                this.sampleRate = 44100;
                this.bufferSize = 4096;
                this.cyclesPerSample = DMG_CLOCK_HZ / this.sampleRate;

                this.cycleCounter = 0;
                this.frameSequencerStep = 0;
                this.startupDividerEdges = 0;
                this.clockPhase = 0;

                this.wavePattern = new Uint8Array(16);

                this.outputGains = new Float32Array(4);
                this.resetChannels(false);
                // DMG and CGB boot ROMs leave NR11=$BF, NR12=$F3 and NR52=$F1.
                // The boot chime has decayed; configuring its envelope does not retrigger it.
                this.ch1.duty = 2;
                this.ch1.lengthCounter = 64;
                this.ch1.envelope.configure(0xF3);
                this.ch1.enabled = true;
                this.setMixer(0x77, 0xF3);
            }

            resetChannels(keepLengths) {
                const previous = this.channels;
                this.ch1 = new Channel1(this);
                this.ch2 = new Channel2(this);
                this.ch3 = new WaveChannel(this);
                this.ch4 = new NoiseChannel(this);
                this.channels = [this.ch1, this.ch2, this.ch3, this.ch4];
                if (keepLengths) {
                    for (let i = 0; i < this.channels.length; i++) {
                        this.channels[i].lengthCounter = previous[i].lengthCounter;
                    }
                }
            }

            setMixer(volume, routing) {
                this.masterVolume = volume;
                this.routing = routing;
                const left = ((volume >> 4) & 7) + 1;
                const right = (volume & 7) + 1;
                // Fold the two terminal mixes into the existing mono output.
                for (let i = 0; i < this.outputGains.length; i++) {
                    const leftGain = (routing & (0x10 << i)) ? left : 0;
                    const rightGain = (routing & (1 << i)) ? right : 0;
                    this.outputGains[i] = (leftGain + rightGain) / 64;
                }
            }

            init() {
                if (this.audioCtx) return;
                this.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
                this.sampleRate = this.audioCtx.sampleRate;
                this.cyclesPerSample = DMG_CLOCK_HZ / this.sampleRate;

                this.gainNode = this.audioCtx.createGain();
                this.gainNode.gain.value = this.isMuted ? 0 : this.volume;
                this.gainNode.connect(this.audioCtx.destination);

                this.scriptNode = this.audioCtx.createScriptProcessor(this.bufferSize, 0, 1);
                // Keep one extra block to bridge the independently scheduled audio and animation callbacks.
                this.sampleBuffer = new Float32Array(this.scriptNode.bufferSize * 2);
                this.scriptNode.onaudioprocess = (e) => this.generateAudio(e);
                this.scriptNode.connect(this.gainNode);
            }

            dispose() {
                const context = this.audioCtx;
                if (!context) return;
                this.scriptNode.onaudioprocess = null;
                this.scriptNode.disconnect();
                this.gainNode.disconnect();
                this.audioCtx = null;
                this.scriptNode = null;
                this.gainNode = null;
                this.sampleBuffer = null;
                this.samplesQueued = 0;
                this.sampleRead = 0;
                this.isMuted = true;
                if (context.state !== 'closed') {
                    return context.close().catch(error => console.warn('AudioContext close failed', error));
                }
            }

            toggleMute() {
                if (!this.audioCtx) this.init();

                const context = this.audioCtx;
                if (context.state === 'suspended') {
                    context.resume().catch(error => {
                        if (this.audioCtx === context) console.warn('AudioContext resume failed', error);
                    });
                }

                this.isMuted = !this.isMuted;
                this.gainNode.gain.setValueAtTime(this.isMuted ? 0 : this.volume, this.audioCtx.currentTime);
                return !this.isMuted;
            }

            step(cycles) {
                if (this.enabled) this.stepChannels(cycles);
                if (!this.sampleBuffer) return;

                this.cycleCounter += cycles;
                while (this.cycleCounter >= this.cyclesPerSample) {
                    this.cycleCounter -= this.cyclesPerSample;
                    this.generateSample();
                }
            }

            stepChannels(cycles) {
                this.clockPhase = (this.clockPhase + cycles) & 7;
                this.ch1.step(cycles);
                this.ch2.step(cycles);
                this.ch3.step(cycles);
                this.ch4.step(cycles);
            }

            reloadPulseEnvelopes() {
                if (!this.enabled || this.mmu.gameboy.hardwareMode === 'DMG') return;
                // A zero pace counter reloads on the rising edge and clocks volume on the fall.
                if (this.ch1.enabled) this.ch1.envelope.reload();
                if (this.ch2.enabled) this.ch2.envelope.reload();
            }

            clockFrameSequencer() {
                if (!this.enabled) return;
                // APU power-on with DIV high suppresses the first falling edge.
                if (this.startupDividerEdges === 2) {
                    this.startupDividerEdges = 1;
                    return;
                }
                this.startupDividerEdges = 0;

                const step = this.frameSequencerStep;
                const cgb = this.mmu.gameboy.hardwareMode !== 'DMG';
                if (cgb) {
                    this.ch1.envelope.clockDivider(step === 6);
                    this.ch2.envelope.clockDivider(step === 6);
                }
                if ((step & 1) === 0) { // Length clock at 256 Hz.
                    this.ch1.clockLength();
                    this.ch2.clockLength();
                    this.ch3.clockLength();
                    this.ch4.clockLength();
                }
                if (step === 2 || step === 6) { // Sweep clock at 128 Hz.
                    this.ch1.clockSweep();
                }
                if (step === 7) { // Envelope clock at 64 Hz.
                    if (!cgb) {
                        this.ch1.clockEnvelope();
                        this.ch2.clockEnvelope();
                    }
                    this.ch4.clockEnvelope();
                }
                this.frameSequencerStep = (step + 1) & 7;
            }

            generateSample() {
                const buffer = this.sampleBuffer;
                if (!buffer) return;
                let mixed = 0;
                for (let i = 0; i < this.channels.length; i++) {
                    mixed += this.channels[i].getSample() * this.outputGains[i];
                }
                buffer[(this.sampleRead + this.samplesQueued) % buffer.length] = mixed;
                if (this.samplesQueued < buffer.length) {
                    this.samplesQueued++;
                } else {
                    // After a stalled output callback, retain the most recent audio.
                    this.sampleRead = (this.sampleRead + 1) % buffer.length;
                }
            }

            generateAudio(e) {
                const output = e.outputBuffer.getChannelData(0);
                const buffer = this.sampleBuffer;
                if (!buffer) {
                    output.fill(0);
                    return;
                }
                const count = Math.min(output.length, this.samplesQueued);
                const first = Math.min(count, buffer.length - this.sampleRead);
                output.set(buffer.subarray(this.sampleRead, this.sampleRead + first));
                if (first < count) output.set(buffer.subarray(0, count - first), first);
                if (count < output.length) output.fill(0, count);
                this.sampleRead = (this.sampleRead + count) % buffer.length;
                this.samplesQueued -= count;
            }

            readPcm(low, high) {
                if (!this.enabled) return 0;
                const lowSample = low.enabled ? low.getDigitalSample() : 0;
                const highSample = high.enabled ? high.getDigitalSample() : 0;
                return (highSample << 4) | lowSample;
            }

            readByte(address) {
                switch(address) {
                    case 0xFF10: return 0x80 | (this.ch1.sweepPeriod << 4) | (this.ch1.sweepDirection << 3) | this.ch1.sweepShift;
                    case 0xFF11: return (this.ch1.duty << 6) | 0x3F;
                    case 0xFF12: return (this.ch1.envelope.initialVolume << 4) | (this.ch1.envelope.direction << 3) | this.ch1.envelope.period;
                    case 0xFF13: return 0xFF;
                    case 0xFF14: return (this.ch1.lengthEnabled ? 0x40 : 0) | 0xBF;
                    case 0xFF16: return (this.ch2.duty << 6) | 0x3F;
                    case 0xFF17: return (this.ch2.envelope.initialVolume << 4) | (this.ch2.envelope.direction << 3) | this.ch2.envelope.period;
                    case 0xFF18: return 0xFF;
                    case 0xFF19: return (this.ch2.lengthEnabled ? 0x40 : 0) | 0xBF;
                    case 0xFF1A: return (this.ch3.dacEnabled ? 0x80 : 0) | 0x7F;
                    case 0xFF1B: return 0xFF;
                    case 0xFF1C: return (this.ch3.level << 5) | 0x9F;
                    case 0xFF1D: return 0xFF;
                    case 0xFF1E: return (this.ch3.lengthEnabled ? 0x40 : 0) | 0xBF;
                    case 0xFF20: return 0xFF;
                    case 0xFF21: return (this.ch4.envelope.initialVolume << 4) | (this.ch4.envelope.direction << 3) | this.ch4.envelope.period;
                    case 0xFF22: return (this.ch4.clockShift << 4) | (this.ch4.lfsrWidth << 3) | this.ch4.dividingRatio;
                    case 0xFF23: return (this.ch4.lengthEnabled ? 0x40 : 0) | 0xBF;

                    case 0xFF24: return this.masterVolume;
                    case 0xFF25: return this.routing;
                    case 0xFF26:
                        return (this.enabled ? 0x80 : 0) |
                               0x70 |
                               (this.ch4.enabled ? 0x08 : 0) |
                               (this.ch3.enabled ? 0x04 : 0) |
                               (this.ch2.enabled ? 0x02 : 0) |
                               (this.ch1.enabled ? 0x01 : 0);

                    case 0xFF30: case 0xFF31: case 0xFF32: case 0xFF33:
                    case 0xFF34: case 0xFF35: case 0xFF36: case 0xFF37:
                    case 0xFF38: case 0xFF39: case 0xFF3A: case 0xFF3B:
                    case 0xFF3C: case 0xFF3D: case 0xFF3E: case 0xFF3F:
                        return this.wavePattern[this.ch3.waveRamIndex(address)] ?? 0xFF;
                    case 0xFF76: return this.readPcm(this.ch1, this.ch2);
                    case 0xFF77: return this.readPcm(this.ch3, this.ch4);
                }
                return 0xFF;
            }

            writeChannelControl(channel, value) {
                const trigger = (value & 0x80) !== 0;
                const lengthEnabled = (value & 0x40) !== 0;
                // Power-on with DIV high keeps the extra length clock active until the second edge.
                const extraClock = lengthEnabled && (this.startupDividerEdges > 0 || (this.frameSequencerStep & 1) !== 0);
                if (extraClock && !channel.lengthEnabled && channel.lengthCounter > 0) {
                    channel.lengthCounter--;
                    if (channel.lengthCounter === 0 && !trigger) channel.enabled = false;
                }
                channel.lengthEnabled = lengthEnabled;
                if (trigger) {
                    // A counter that just expired is reloaded by this same trigger.
                    const reloadLength = channel.lengthCounter === 0;
                    channel.trigger();
                    if (reloadLength && extraClock) channel.clockLength();
                }
            }

            writeByte(address, value) {
                if (address >= 0xFF30 && address <= 0xFF3F) {
                    const index = this.ch3.waveRamIndex(address);
                    if (index >= 0) this.wavePattern[index] = value;
                    return;
                }
                if (address === 0xFF26) {
                    const power = (value & 0x80) !== 0;
                    if (this.enabled === power) return;
                    this.enabled = power;
                    this.frameSequencerStep = 0;
                    this.startupDividerEdges = power && this.mmu.timer.apuDividerHigh ? 2 : 0;
                    this.clockPhase = 0;
                    if (!power) {
                        this.resetChannels(this.mmu.gameboy.hardwareMode === 'DMG');
                        this.setMixer(0, 0);
                    }
                    return;
                }
                if (!this.enabled) {
                    // Only DMG length counters and wave RAM accept writes with the APU off.
                    if (this.mmu.gameboy.hardwareMode !== 'DMG') return;
                    if (address !== 0xFF11 && address !== 0xFF16 && address !== 0xFF1B && address !== 0xFF20) return;
                    if (address !== 0xFF1B) value &= 0x3F;
                }

                switch(address) {
                    case 0xFF10: this.ch1.writeSweep(value); break;
                    case 0xFF11: this.ch1.duty = value >> 6; this.ch1.lengthCounter = 64 - (value & 0x3F); break;
                    case 0xFF12: this.ch1.writeEnvelope(value); break;
                    case 0xFF13: this.ch1.writeFrequency(value); break;
                    case 0xFF14:
                        this.ch1.writeFrequency(value, true);
                        this.writeChannelControl(this.ch1, value);
                        break;
                    case 0xFF16: this.ch2.duty = value >> 6; this.ch2.lengthCounter = 64 - (value & 0x3F); break;
                    case 0xFF17: this.ch2.writeEnvelope(value); break;
                    case 0xFF18: this.ch2.writeFrequency(value); break;
                    case 0xFF19:
                        this.ch2.writeFrequency(value, true);
                        this.writeChannelControl(this.ch2, value);
                        break;
                    case 0xFF1A:
                        this.ch3.dacEnabled = (value & 0x80) !== 0;
                        if (!this.ch3.dacEnabled) this.ch3.enabled = false;
                        break;
                    case 0xFF1B: this.ch3.lengthCounter = 256 - value; break;
                    case 0xFF1C: this.ch3.level = (value >> 5) & 0x03; break;
                    case 0xFF1D: this.ch3.freq = (this.ch3.freq & 0x0700) | value; break;
                    case 0xFF1E:
                        this.ch3.freq = (this.ch3.freq & 0x00FF) | ((value & 0x07) << 8);
                        this.writeChannelControl(this.ch3, value);
                        break;
                    case 0xFF20: this.ch4.lengthCounter = 64 - (value & 0x3F); break;
                    case 0xFF21:
                        this.ch4.envelope.configure(value);
                        if (!this.ch4.envelope.dacEnabled) this.ch4.enabled = false;
                        break;
                    case 0xFF22: this.ch4.writeClockControl(value); break;
                    case 0xFF23:
                        this.writeChannelControl(this.ch4, value);
                        break;
                    case 0xFF24: this.setMixer(value, this.routing); break;
                    case 0xFF25: this.setMixer(this.masterVolume, value); break;
                }
            }
        }

        // --- Central Processing Unit (CPU) ---
        class CPU {
             constructor(mmu) {
                this.mmu = mmu;
                this.FLAG_Z = 0x80; this.FLAG_N = 0x40; this.FLAG_H = 0x20; this.FLAG_C = 0x10;
                this.reset();
            }

            reset(romData, hardwareMode = 'DMG') {
                this.pc = 0x0100;
                this.sp = 0xFFFE;
                if (hardwareMode === 'DMG') {
                    this.af = romData?.[0x014D] ? 0x01B0 : 0x0180;
                    this.bc = 0x0013;
                    this.de = 0x00D8;
                    this.hl = 0x014D;
                } else if (hardwareMode === 'CGB-DMG') {
                    const titleChecksum = cgbCompatTitleChecksum(romData);
                    this.af = 0x1180;
                    this.bc = titleChecksum << 8;
                    this.de = 0x0008;
                    // These title checksums make the boot ROM write the DMG logo tilemap.
                    this.hl = titleChecksum === 0x43 || titleChecksum === 0x58 ? 0x991A : 0x007C;
                } else {
                    this.af = 0x1180;
                    this.bc = 0x0000;
                    this.de = 0xFF56;
                    this.hl = 0x000D;
                }

                this.ime = false;
                this.imeEnableDelay = 0;
                this.halted = false;
                this.haltBug = false;
            }

            get af() { return (this.a << 8) | this.f; }
            set af(val) { this.a = (val >> 8) & 0xFF; this.f = val & 0xF0; }
            get bc() { return (this.b << 8) | this.c; }
            set bc(val) { this.b = (val >> 8) & 0xFF; this.c = val & 0xFF; }
            get de() { return (this.d << 8) | this.e; }
            set de(val) { this.d = (val >> 8) & 0xFF; this.e = val & 0xFF; }
            get hl() { return (this.h << 8) | this.l; }
            set hl(val) { this.h = (val >> 8) & 0xFF; this.l = val & 0xFF; }

            step() {
                this.elapsedCycles = 0;
                const pending = this.pendingInterrupts();
                if (this.halted && !pending) {
                    this.tick(4);
                    return this.elapsedCycles;
                }
                this.halted = false;

                const opcode = this.readByte(this.pc);
                // Timer and serial can assert IF during opcode fetch, before the CPU
                // samples interrupts. A taken interrupt discards the fetched opcode.
                if (this.ime && (pending || (this.pendingInterrupts() & (TIMER_INTERRUPT | SERIAL_INTERRUPT)))) {
                    this.dispatchInterrupt();
                } else {
                    if (this.haltBug) {
                        this.haltBug = false;
                    } else {
                        this.pc = (this.pc + 1) & 0xFFFF;
                    }
                    const cycles = this.executeOpcode(opcode);
                    this.tick(cycles - this.elapsedCycles);
                    this._updateImeEnableDelay();
                }
                return this.elapsedCycles;
            }

            tick(cycles) {
                if (cycles === 0) return;
                this.elapsedCycles += cycles;
                this.mmu.gameboy.advanceComponents(cycles);
            }

            readByte(address) {
                this.tick(4);
                return this.mmu.readCpuByte(address);
            }

            writeByte(address, value) {
                if (address === 0xFF40) {
                    const changed = this.mmu.memory[address] ^ value;
                    // The fetchers and mixer sample LCDC before the bus cycle can finish the line.
                    if (!(changed & 0x80) && (changed & LCDC_TIMED_BITS)) this.mmu.gameboy.ppu.recordLcdcChanges(changed, value);
                } else if (address === 0xFF42 || address === 0xFF43) {
                    // The BG map fetch can see the new tile coordinates during the write cycle.
                    this.mmu.gameboy.ppu.recordBackgroundScroll(address, value);
                } else if (address >= 0xFF47 && address <= 0xFF49) {
                    const ppu = this.mmu.gameboy.ppu;
                    // The CGB-D palette latch is two dots earlier than the mixer timing used for LCDC.1.
                    ppu.recordDmgPalette(address, value, ppu.modeClock - 2);
                }
                this.tick(4);
                this.mmu.writeCpuByte(address, value);
            }

            fetchByte() {
                const value = this.readByte(this.pc);
                this.pc = (this.pc + 1) & 0xFFFF;
                return value;
            }

            fetchWord() {
                const low = this.fetchByte();
                return low | (this.fetchByte() << 8);
            }

            pendingInterrupts() {
                const io = this.mmu.memory;
                return io[0xFF0F] & io[0xFFFF] & 0x1F;
            }

            dispatchInterrupt() {
                this.ime = false;
                this.imeEnableDelay = 0;
                if (this.haltBug) {
                    // EI followed by a bugged HALT returns to the HALT instruction.
                    this.pc = (this.pc - 1) & 0xFFFF;
                    this.haltBug = false;
                }

                const io = this.mmu.memory;
                this.tick(4); // M2 follows the discarded opcode fetch in M1.
                this.sp = (this.sp - 1) & 0xFFFF;
                this.writeByte(this.sp, this.pc >> 8);
                const enabled = io[0xFFFF]; // A push to IE can still change the vector here.
                this.sp = (this.sp - 1) & 0xFFFF;
                this.writeByte(this.sp, this.pc & 0xFF);

                const requests = enabled & io[0xFF0F] & 0x1F;
                if (requests === 0) {
                    this.pc = 0;
                } else {
                    const interrupt = requests & -requests;
                    io[0xFF0F] &= ~interrupt;
                    this.pc = 0x0040 + (31 - Math.clz32(interrupt)) * 8;
                }
                this.tick(4); // M5 before fetching the first handler instruction.
            }

            push(value) {
                this.tick(4); // Internal cycle before the high and low writes.
                this.sp = (this.sp - 1) & 0xFFFF;
                this.writeByte(this.sp, value >> 8);
                this.sp = (this.sp - 1) & 0xFFFF;
                this.writeByte(this.sp, value & 0xFF);
            }

            pop() {
                const low = this.readByte(this.sp);
                this.sp = (this.sp + 1) & 0xFFFF;
                const high = this.readByte(this.sp);
                this.sp = (this.sp + 1) & 0xFFFF;
                return low | (high << 8);
            }

            _inc8(value) {
                const result = (value + 1) & 0xFF;
                this.f &= this.FLAG_C;
                if (result === 0) this.f |= this.FLAG_Z;
                if ((value & 0x0F) + 1 > 0x0F) this.f |= this.FLAG_H;
                return result;
            }

            _dec8(value) {
                const result = (value - 1) & 0xFF;
                this.f &= this.FLAG_C;
                this.f |= this.FLAG_N;
                if (result === 0) this.f |= this.FLAG_Z;
                if ((value & 0x0F) === 0) this.f |= this.FLAG_H;
                return result;
            }

            _cp(value) {
                const result = this.a - value;
                this.f = this.FLAG_N;
                if ((result & 0xFF) === 0) this.f |= this.FLAG_Z;
                if (((this.a & 0x0F) - (value & 0x0F)) < 0) this.f |= this.FLAG_H;
                if (this.a < value) this.f |= this.FLAG_C;
            }

            _sub(value, useCarry = false) {
                const carry = useCarry && (this.f & this.FLAG_C) ? 1 : 0;
                const result = this.a - value - carry;
                this.f = this.FLAG_N;
                if (((this.a & 0x0F) - (value & 0x0F) - carry) < 0) this.f |= this.FLAG_H;
                if (result < 0) this.f |= this.FLAG_C;
                this.a = result & 0xFF;
                if (this.a === 0) this.f |= this.FLAG_Z;
            }

            _add(value, useCarry = false) {
                const carry = useCarry && (this.f & this.FLAG_C) ? 1 : 0;
                const result = this.a + value + carry;
                this.f = 0;
                if ((result & 0xFF) === 0) this.f |= this.FLAG_Z;
                if (((this.a & 0x0F) + (value & 0x0F) + carry) > 0x0F) this.f |= this.FLAG_H;
                if (result > 0xFF) this.f |= this.FLAG_C;
                this.a = result & 0xFF;
            }

            _addHL(value) {
                const result = this.hl + value;
                this.f = (this.f & this.FLAG_Z);
                if (((this.hl & 0xFFF) + (value & 0xFFF)) > 0xFFF) this.f |= this.FLAG_H;
                if (result > 0xFFFF) this.f |= this.FLAG_C;
                this.hl = result & 0xFFFF;
            }

            _addSignedOffsetToSP(offset) {
                const signedOffset = offset << 24 >> 24;
                const result = (this.sp + signedOffset) & 0xFFFF;
                this.f = 0;
                if (((this.sp & 0x0F) + (signedOffset & 0x0F)) > 0x0F) this.f |= this.FLAG_H;
                if (((this.sp & 0xFF) + (signedOffset & 0xFF)) > 0xFF) this.f |= this.FLAG_C;
                return result;
            }

            _updateImeEnableDelay() {
                if (this.imeEnableDelay > 0) {
                    this.imeEnableDelay--;
                    if (this.imeEnableDelay === 0) {
                        this.ime = true;
                    }
                }
            }

            executeOpcode(opcode) {
                let cycles = 4;
                switch(opcode) {
                    case 0x08: { const address = this.fetchWord(); this.writeByte(address, this.sp & 0xFF); this.writeByte((address + 1) & 0xFFFF, this.sp >> 8); cycles = 20; break; }
                    case 0x06: this.b = this.fetchByte(); cycles = 8; break;
                    case 0x09: this._addHL(this.bc); cycles = 8; break;
                    case 0x0E: this.c = this.fetchByte(); cycles = 8; break;
                    case 0x10:
                        this.pc = (this.pc + 1) & 0xFFFF;
                        if (!this.mmu.gameboy.toggleDoubleSpeed()) this.halted = true;
                        break;
                    case 0x16: this.d = this.fetchByte(); cycles = 8; break;
                    case 0x19: this._addHL(this.de); cycles = 8; break;
                    case 0x1E: this.e = this.fetchByte(); cycles = 8; break;
                    case 0x26: this.h = this.fetchByte(); cycles = 8; break;
                    case 0x29: this._addHL(this.hl); cycles = 8; break;
                    case 0x2F: this.a = ~this.a & 0xFF; this.f |= this.FLAG_N | this.FLAG_H; break;
                    case 0x2E: this.l = this.fetchByte(); cycles = 8; break;
                    case 0x30: { const offset = this.fetchByte(); if ((this.f & this.FLAG_C) === 0) { this.pc = (this.pc + (offset << 24 >> 24)) & 0xFFFF; cycles = 12; } else { cycles = 8; } break; }
                    case 0x34: this.writeByte(this.hl, this._inc8(this.readByte(this.hl))); cycles = 12; break;
                    case 0x35: this.writeByte(this.hl, this._dec8(this.readByte(this.hl))); cycles = 12; break;
                    case 0x36: this.writeByte(this.hl, this.fetchByte()); cycles = 12; break;
                    case 0x37: this.f = (this.f & this.FLAG_Z) | this.FLAG_C; break;
                    case 0x38: { const offset = this.fetchByte(); if ((this.f & this.FLAG_C) !== 0) { this.pc = (this.pc + (offset << 24 >> 24)) & 0xFFFF; cycles = 12; } else { cycles = 8; } break; }
                    case 0x39: this._addHL(this.sp); cycles = 8; break;
                    case 0x3E: this.a = this.fetchByte(); cycles = 8; break;
                    case 0x3F: this.f ^= this.FLAG_C; this.f &= ~(this.FLAG_N | this.FLAG_H); break;
                    case 0x7F: this.a = this.a; break; case 0x78: this.a = this.b; break; case 0x79: this.a = this.c; break; case 0x7A: this.a = this.d; break; case 0x7B: this.a = this.e; break; case 0x7C: this.a = this.h; break; case 0x7D: this.a = this.l; break;
                    case 0x76:
                        if (!this.ime && this.pendingInterrupts()) {
                            this.haltBug = true;
                        } else {
                            this.halted = true;
                        }
                        break;
                    case 0x40: break; case 0x41: this.b = this.c; break; case 0x42: this.b = this.d; break; case 0x43: this.b = this.e; break; case 0x44: this.b = this.h; break; case 0x45: this.b = this.l; break; case 0x46: this.b = this.readByte(this.hl); cycles = 8; break; case 0x47: this.b = this.a; break;
                    case 0x48: this.c = this.b; break; case 0x49: break; case 0x4A: this.c = this.d; break; case 0x4B: this.c = this.e; break; case 0x4C: this.c = this.h; break; case 0x4D: this.c = this.l; break; case 0x4E: this.c = this.readByte(this.hl); cycles = 8; break; case 0x4F: this.c = this.a; break;
                    case 0x50: this.d = this.b; break; case 0x51: this.d = this.c; break; case 0x52: break; case 0x53: this.d = this.e; break; case 0x54: this.d = this.h; break; case 0x55: this.d = this.l; break; case 0x56: this.d = this.readByte(this.hl); cycles = 8; break; case 0x57: this.d = this.a; break;
                    case 0x58: this.e = this.b; break; case 0x59: this.e = this.c; break; case 0x5A: this.e = this.d; break; case 0x5B: break; case 0x5C: this.e = this.h; break; case 0x5D: this.e = this.l; break; case 0x5E: this.e = this.readByte(this.hl); cycles = 8; break; case 0x5F: this.e = this.a; break;
                    case 0x60: this.h = this.b; break; case 0x61: this.h = this.c; break; case 0x62: this.h = this.d; break; case 0x63: this.h = this.e; break; case 0x64: break; case 0x65: this.h = this.l; break; case 0x66: this.h = this.readByte(this.hl); cycles = 8; break; case 0x67: this.h = this.a; break;
                    case 0x68: this.l = this.b; break; case 0x69: this.l = this.c; break; case 0x6A: this.l = this.d; break; case 0x6B: this.l = this.e; break; case 0x6C: this.l = this.h; break; case 0x6D: break; case 0x6E: this.l = this.readByte(this.hl); cycles = 8; break; case 0x6F: this.l = this.a; break;
                    case 0x0A: this.a = this.readByte(this.bc); cycles = 8; break; case 0x1A: this.a = this.readByte(this.de); cycles = 8; break; case 0x7E: this.a = this.readByte(this.hl); cycles = 8; break;
                    case 0x02: this.writeByte(this.bc, this.a); cycles = 8; break; case 0x12: this.writeByte(this.de, this.a); cycles = 8; break;
                    case 0x70: this.writeByte(this.hl, this.b); cycles = 8; break; case 0x71: this.writeByte(this.hl, this.c); cycles = 8; break; case 0x72: this.writeByte(this.hl, this.d); cycles = 8; break; case 0x73: this.writeByte(this.hl, this.e); cycles = 8; break; case 0x74: this.writeByte(this.hl, this.h); cycles = 8; break; case 0x75: this.writeByte(this.hl, this.l); cycles = 8; break; case 0x77: this.writeByte(this.hl, this.a); cycles = 8; break;
                    case 0x01: this.bc = this.fetchWord(); cycles = 12; break; case 0x11: this.de = this.fetchWord(); cycles = 12; break; case 0x21: this.hl = this.fetchWord(); cycles = 12; break; case 0x31: this.sp = this.fetchWord(); cycles = 12; break;
                    case 0x04: this.b = this._inc8(this.b); break; case 0x0C: this.c = this._inc8(this.c); break; case 0x14: this.d = this._inc8(this.d); break; case 0x1C: this.e = this._inc8(this.e); break; case 0x24: this.h = this._inc8(this.h); break; case 0x2C: this.l = this._inc8(this.l); break; case 0x3C: this.a = this._inc8(this.a); break;
                    case 0x05: this.b = this._dec8(this.b); break; case 0x0D: this.c = this._dec8(this.c); break; case 0x15: this.d = this._dec8(this.d); break; case 0x1D: this.e = this._dec8(this.e); break; case 0x25: this.h = this._dec8(this.h); break; case 0x2D: this.l = this._dec8(this.l); break; case 0x3D: this.a = this._dec8(this.a); break;
                    case 0x03: this.bc = (this.bc + 1) & 0xFFFF; cycles = 8; break; case 0x13: this.de = (this.de + 1) & 0xFFFF; cycles = 8; break; case 0x23: this.hl = (this.hl + 1) & 0xFFFF; cycles = 8; break; case 0x33: this.sp = (this.sp + 1) & 0xFFFF; cycles = 8; break;
                    case 0x0B: this.bc = (this.bc - 1) & 0xFFFF; cycles = 8; break; case 0x1B: this.de = (this.de - 1) & 0xFFFF; cycles = 8; break; case 0x2B: this.hl = (this.hl - 1) & 0xFFFF; cycles = 8; break; case 0x3B: this.sp = (this.sp - 1) & 0xFFFF; cycles = 8; break;
                    case 0x18: { const offset = this.fetchByte(); this.pc = (this.pc + (offset << 24 >> 24)) & 0xFFFF; cycles = 12; break; }
                    case 0x20: { const offset = this.fetchByte(); if ((this.f & this.FLAG_Z) === 0) { this.pc = (this.pc + (offset << 24 >> 24)) & 0xFFFF; cycles = 12; } else { cycles = 8; } break; }
                    case 0x28: { const offset = this.fetchByte(); if ((this.f & this.FLAG_Z) !== 0) { this.pc = (this.pc + (offset << 24 >> 24)) & 0xFFFF; cycles = 12; } else { cycles = 8; } break; }
                    case 0xC3: this.pc = this.fetchWord(); cycles = 16; break;
                    case 0xC2: { const address = this.fetchWord(); if ((this.f & this.FLAG_Z) === 0) { this.pc = address; cycles = 16; } else { cycles = 12; } break; }
                    case 0xCA: { const address = this.fetchWord(); if ((this.f & this.FLAG_Z) !== 0) { this.pc = address; cycles = 16; } else { cycles = 12; } break; }
                    case 0xDA: { const address = this.fetchWord(); if ((this.f & this.FLAG_C) !== 0) { this.pc = address; cycles = 16; } else { cycles = 12; } break; }
                    case 0xD2: { const address = this.fetchWord(); if ((this.f & this.FLAG_C) === 0) { this.pc = address; cycles = 16; } else { cycles = 12; } break; }
                    case 0xE9: this.pc = this.hl; break;
                    case 0xC9: this.pc = this.pop(); cycles = 16; break;
                    case 0xD9: this.pc = this.pop(); this.ime = true; cycles = 16; break;
                    case 0xC0: if ((this.f & this.FLAG_Z) === 0) { this.tick(4); this.pc = this.pop(); cycles = 20; } else { cycles = 8; } break;
                    case 0xC8: if ((this.f & this.FLAG_Z) !== 0) { this.tick(4); this.pc = this.pop(); cycles = 20; } else { cycles = 8; } break;
                    case 0xD0: if ((this.f & this.FLAG_C) === 0) { this.tick(4); this.pc = this.pop(); cycles = 20; } else { cycles = 8; } break;
                    case 0xD8: if ((this.f & this.FLAG_C) !== 0) { this.tick(4); this.pc = this.pop(); cycles = 20; } else { cycles = 8; } break;
                    case 0xC4: { const address = this.fetchWord(); if ((this.f & this.FLAG_Z) === 0) { this.push(this.pc); this.pc = address; cycles = 24; } else { cycles = 12; } break; }
                    case 0xCC: { const address = this.fetchWord(); if ((this.f & this.FLAG_Z) !== 0) { this.push(this.pc); this.pc = address; cycles = 24; } else { cycles = 12; } break; }
                    case 0xD4: { const address = this.fetchWord(); if ((this.f & this.FLAG_C) === 0) { this.push(this.pc); this.pc = address; cycles = 24; } else { cycles = 12; } break; }
                    case 0xDC: { const address = this.fetchWord(); if ((this.f & this.FLAG_C) !== 0) { this.push(this.pc); this.pc = address; cycles = 24; } else { cycles = 12; } break; }
                    case 0xCD: { const address = this.fetchWord(); this.push(this.pc); this.pc = address; cycles = 24; break; }
                    case 0xF5: this.push(this.af); cycles = 16; break; case 0xC5: this.push(this.bc); cycles = 16; break; case 0xD5: this.push(this.de); cycles = 16; break; case 0xE5: this.push(this.hl); cycles = 16; break;
                    case 0xF1: this.af = this.pop(); cycles = 12; break; case 0xC1: this.bc = this.pop(); cycles = 12; break; case 0xD1: this.de = this.pop(); cycles = 12; break; case 0xE1: this.hl = this.pop(); cycles = 12; break;
                    case 0x27: { let a = this.a; let c = 0; if ((this.f & this.FLAG_H) || (!(this.f & this.FLAG_N) && (a & 0x0F) > 9)) c |= 0x06; if ((this.f & this.FLAG_C) || (!(this.f & this.FLAG_N) && a > 0x99)) c |= 0x60; a += (this.f & this.FLAG_N) ? -c : c; this.f &= ~(this.FLAG_Z | this.FLAG_H); if ((c & 0x60) !== 0) this.f |= this.FLAG_C; this.a = a & 0xFF; if (this.a === 0) this.f |= this.FLAG_Z; break; }
                    case 0x87: this._add(this.a); break; case 0x80: this._add(this.b); break; case 0x81: this._add(this.c); break; case 0x82: this._add(this.d); break; case 0x83: this._add(this.e); break; case 0x84: this._add(this.h); break; case 0x85: this._add(this.l); break; case 0x86: this._add(this.readByte(this.hl)); cycles = 8; break;
                    case 0x8F: this._add(this.a, true); break; case 0x88: this._add(this.b, true); break; case 0x89: this._add(this.c, true); break; case 0x8A: this._add(this.d, true); break; case 0x8B: this._add(this.e, true); break; case 0x8C: this._add(this.h, true); break; case 0x8D: this._add(this.l, true); break; case 0x8E: this._add(this.readByte(this.hl), true); cycles = 8; break;
                    case 0xC6: this._add(this.fetchByte()); cycles = 8; break; case 0xCE: this._add(this.fetchByte(), true); cycles = 8; break;
                    case 0x97: this._sub(this.a); break; case 0x90: this._sub(this.b); break; case 0x91: this._sub(this.c); break; case 0x92: this._sub(this.d); break; case 0x93: this._sub(this.e); break; case 0x94: this._sub(this.h); break; case 0x95: this._sub(this.l); break; case 0x96: this._sub(this.readByte(this.hl)); cycles = 8; break;
                    case 0xD6: this._sub(this.fetchByte()); cycles = 8; break;
                    case 0x9F: this._sub(this.a, true); break; case 0x98: this._sub(this.b, true); break; case 0x99: this._sub(this.c, true); break; case 0x9A: this._sub(this.d, true); break; case 0x9B: this._sub(this.e, true); break; case 0x9C: this._sub(this.h, true); break; case 0x9D: this._sub(this.l, true); break; case 0x9E: this._sub(this.readByte(this.hl), true); cycles = 8; break;
                    case 0xDE: this._sub(this.fetchByte(), true); cycles = 8; break;
                    case 0xA7: this.a &= this.a; this.f = (this.a === 0 ? this.FLAG_Z : 0) | this.FLAG_H; break; case 0xA0: this.a &= this.b; this.f = (this.a === 0 ? this.FLAG_Z : 0) | this.FLAG_H; break; case 0xA1: this.a &= this.c; this.f = (this.a === 0 ? this.FLAG_Z : 0) | this.FLAG_H; break; case 0xA2: this.a &= this.d; this.f = (this.a === 0 ? this.FLAG_Z : 0) | this.FLAG_H; break; case 0xA3: this.a &= this.e; this.f = (this.a === 0 ? this.FLAG_Z : 0) | this.FLAG_H; break; case 0xA4: this.a &= this.h; this.f = (this.a === 0 ? this.FLAG_Z : 0) | this.FLAG_H; break; case 0xA5: this.a &= this.l; this.f = (this.a === 0 ? this.FLAG_Z : 0) | this.FLAG_H; break;
                    case 0xA6: this.a &= this.readByte(this.hl); this.f = (this.a === 0 ? this.FLAG_Z : 0) | this.FLAG_H; cycles = 8; break;
                    case 0xAF: this.a ^= this.a; this.f = this.FLAG_Z; break; case 0xAE: this.a ^= this.readByte(this.hl); this.f = (this.a === 0 ? this.FLAG_Z : 0); cycles = 8; break;
                    case 0xA8: this.a ^= this.b; this.f = (this.a === 0 ? this.FLAG_Z : 0); break; case 0xA9: this.a ^= this.c; this.f = (this.a === 0 ? this.FLAG_Z : 0); break; case 0xAA: this.a ^= this.d; this.f = (this.a === 0 ? this.FLAG_Z : 0); break; case 0xAB: this.a ^= this.e; this.f = (this.a === 0 ? this.FLAG_Z : 0); break; case 0xAC: this.a ^= this.h; this.f = (this.a === 0 ? this.FLAG_Z : 0); break; case 0xAD: this.a ^= this.l; this.f = (this.a === 0 ? this.FLAG_Z : 0); break;
                    case 0xB7: this.a |= this.a; this.f = (this.a === 0 ? this.FLAG_Z : 0); break; case 0xB0: this.a |= this.b; this.f = (this.a === 0 ? this.FLAG_Z : 0); break; case 0xB1: this.a |= this.c; this.f = (this.a === 0 ? this.FLAG_Z : 0); break; case 0xB2: this.a |= this.d; this.f = (this.a === 0 ? this.FLAG_Z : 0); break; case 0xB3: this.a |= this.e; this.f = (this.a === 0 ? this.FLAG_Z : 0); break; case 0xB4: this.a |= this.h; this.f = (this.a === 0 ? this.FLAG_Z : 0); break; case 0xB5: this.a |= this.l; this.f = (this.a === 0 ? this.FLAG_Z : 0); break;
                    case 0xB6: this.a |= this.readByte(this.hl); this.f = (this.a === 0 ? this.FLAG_Z : 0); cycles = 8; break;
                    case 0xB8: this._cp(this.b); break; case 0xB9: this._cp(this.c); break; case 0xBA: this._cp(this.d); break; case 0xBB: this._cp(this.e); break; case 0xBC: this._cp(this.h); break; case 0xBD: this._cp(this.l); break; case 0xBE: this._cp(this.readByte(this.hl)); cycles = 8; break; case 0xBF: this._cp(this.a); break;
                    case 0xE6: this.a &= this.fetchByte(); this.f = (this.a === 0 ? this.FLAG_Z : 0) | this.FLAG_H; cycles = 8; break;
                    case 0xE8: { const offset = this.fetchByte(); this.sp = this._addSignedOffsetToSP(offset); cycles = 16; break; }
                    case 0xEE: this.a ^= this.fetchByte(); this.f = (this.a === 0 ? this.FLAG_Z : 0); cycles = 8; break;
                    case 0xF6: this.a |= this.fetchByte(); this.f = (this.a === 0 ? this.FLAG_Z : 0); cycles = 8; break;
                    case 0xF8: { const offset = this.fetchByte(); this.hl = this._addSignedOffsetToSP(offset); cycles = 12; break; }
                    case 0xF9: this.sp = this.hl; cycles = 8; break;
                    case 0xFA: this.a = this.readByte(this.fetchWord()); cycles = 16; break;
                    case 0xFE: { const n = this.fetchByte(); this._cp(n); cycles = 8; break; }
                    case 0x17: { const c = (this.f & this.FLAG_C) ? 1 : 0; this.f = (this.a & 0x80) ? this.FLAG_C : 0; this.a = ((this.a << 1) | c) & 0xFF; break; }
                    case 0x07: { const c = (this.a & 0x80) ? 1 : 0; this.a = ((this.a << 1) | c) & 0xFF; this.f = c ? this.FLAG_C : 0; break; }
                    case 0x0F: { const c = this.a & 0x01; this.a = (this.a >> 1) | (c << 7); this.f = c ? this.FLAG_C : 0; break; }
                    case 0x1F: { const c = (this.f & this.FLAG_C) ? 1 : 0; const n = this.a & 0x01; this.a = (this.a >> 1) | (c << 7); this.f = n ? this.FLAG_C : 0; break; }
                    case 0x00: break; case 0xF3: this.ime = false; this.imeEnableDelay = 0; break; case 0xFB: if (!this.ime && this.imeEnableDelay === 0) this.imeEnableDelay = 2; break;
                    case 0xCB: cycles = this.executeCBOpcode(); break;
                    case 0x22: this.writeByte(this.hl, this.a); this.hl = (this.hl + 1) & 0xFFFF; cycles = 8; break;
                    case 0x32: this.writeByte(this.hl, this.a); this.hl = (this.hl - 1) & 0xFFFF; cycles = 8; break;
                    case 0x2A: this.a = this.readByte(this.hl); this.hl = (this.hl + 1) & 0xFFFF; cycles = 8; break;
                    case 0x3A: this.a = this.readByte(this.hl); this.hl = (this.hl - 1) & 0xFFFF; cycles = 8; break;
                    case 0xE0: this.writeByte(0xFF00 + this.fetchByte(), this.a); cycles = 12; break;
                    case 0xF0: this.a = this.readByte(0xFF00 + this.fetchByte()); cycles = 12; break;
                    case 0xE2: this.writeByte(0xFF00 + this.c, this.a); cycles = 8; break;
                    case 0xF2: this.a = this.readByte(0xFF00 + this.c); cycles = 8; break;
                    case 0xEA: this.writeByte(this.fetchWord(), this.a); cycles = 16; break;
                    case 0xC7: this.push(this.pc); this.pc = 0x00; cycles = 16; break; case 0xCF: this.push(this.pc); this.pc = 0x08; cycles = 16; break; case 0xD7: this.push(this.pc); this.pc = 0x10; cycles = 16; break; case 0xDF: this.push(this.pc); this.pc = 0x18; cycles = 16; break;
                    case 0xE7: this.push(this.pc); this.pc = 0x20; cycles = 16; break; case 0xEF: this.push(this.pc); this.pc = 0x28; cycles = 16; break; case 0xF7: this.push(this.pc); this.pc = 0x30; cycles = 16; break; case 0xFF: this.push(this.pc); this.pc = 0x38; cycles = 16; break;
                    default:
                        const prevPC = (this.pc - 1) & 0xFFFF;
                        if (!DebugOpcodes.includes(opcode)) {
                            DebugOpcodes.push(opcode);
                            console.warn(`Unbekannter Opcode: 0x${(opcode || 0).toString(16).toUpperCase()} bei PC: 0x${prevPC.toString(16).toUpperCase()}`);
                        }
                        cycles = 4;
                        break;
                }
                return cycles;
            }

            executeCBOpcode() {
                const cbOpcode = this.fetchByte(); let cycles = 8;
                const getReg = (c) => { switch(c) { case 0: return this.b; case 1: return this.c; case 2: return this.d; case 3: return this.e; case 4: return this.h; case 5: return this.l; case 6: cycles = cbOpcode >= 0x40 && cbOpcode <= 0x7F ? 12 : 16; return this.readByte(this.hl); case 7: return this.a; } };
                const setReg = (c, v) => { switch(c) { case 0: this.b=v; break; case 1: this.c=v; break; case 2: this.d=v; break; case 3: this.e=v; break; case 4: this.h=v; break; case 5: this.l=v; break; case 6: this.writeByte(this.hl, v); break; case 7: this.a=v; break; } };
                const regCode = cbOpcode & 0x07; let value = getReg(regCode);
                if (cbOpcode <= 0x07) { const c = (value & 0x80) ? 1 : 0; value = ((value << 1) | c) & 0xFF; this.f = c ? this.FLAG_C : 0; if(value===0) this.f|=this.FLAG_Z; setReg(regCode, value); }
                else if (cbOpcode <= 0x0F) { const c = value & 0x01; value = (value >> 1) | (c << 7); this.f = c ? this.FLAG_C : 0; if(value===0) this.f|=this.FLAG_Z; setReg(regCode, value); }
                else if (cbOpcode <= 0x17) { const c = (this.f & this.FLAG_C) ? 1 : 0; const n = (value & 0x80) ? 1:0; value=((value << 1)|c)&0xFF; this.f = n ? this.FLAG_C:0; if(value===0) this.f|=this.FLAG_Z; setReg(regCode, value); }
                else if (cbOpcode <= 0x1F) { const c = (this.f & this.FLAG_C) ? 1:0; const n = value & 0x01; value=(value>>1)|(c<<7); this.f = n ? this.FLAG_C:0; if(value===0) this.f|=this.FLAG_Z; setReg(regCode, value); }
                else if (cbOpcode <= 0x27) { const c = (value & 0x80) ? 1:0; value=(value<<1)&0xFF; this.f = c ? this.FLAG_C:0; if(value===0) this.f|=this.FLAG_Z; setReg(regCode, value); }
                else if (cbOpcode <= 0x2F) { const c = value & 0x01; value=(value>>1)|(value&0x80); this.f = c ? this.FLAG_C:0; if(value===0) this.f|=this.FLAG_Z; setReg(regCode, value); }
                else if (cbOpcode <= 0x37) { value = ((value&0x0F)<<4)|(value>>4); this.f = value===0 ? this.FLAG_Z:0; setReg(regCode, value); }
                else if (cbOpcode <= 0x3F) { const c = value & 0x01; value = value >> 1; this.f = c ? this.FLAG_C:0; if(value===0) this.f|=this.FLAG_Z; setReg(regCode, value); }
                else if (cbOpcode <= 0x7F) { const bit = (cbOpcode - 0x40) >> 3; this.f &= this.FLAG_C; this.f|=this.FLAG_H; if (!((value>>bit)&1)) this.f|=this.FLAG_Z; }
                else if (cbOpcode <= 0xBF) { const bit = (cbOpcode - 0x80) >> 3; value &= ~(1<<bit); setReg(regCode, value); }
                else if (cbOpcode <= 0xFF) { const bit = (cbOpcode - 0xC0) >> 3; value |= (1<<bit); setReg(regCode, value); }
                return cycles;
            }
        }

        // --- Main Emulator Class ---
        export class GameBoy {
            constructor(screen, { model = 'auto' } = {}) {
                this.ctx = screen.getContext('2d');
                this.model = model;
                this.hardwareMode = 'DMG';
                this.doubleSpeed = false;
                this.prepareSpeedSwitch = false;
                this.speedSwitchDots = 0;
                this.elapsedDots = 0;
                this.mmu = new MMU(this);
                this.apu = new APU(this.mmu);
                this.mmu.apu = this.apu;
                this.joypad = this.mmu.joypad;
                this.cpu = new CPU(this.mmu);
                this.ppu = new PPU(this.mmu, this.ctx);
                this.timer = new Timer(this.mmu);
                this.mmu.timer = this.timer;
                this.isRunning = false;
                this.isRumbling = false;
                this.animationFrameId = null;
                this.lastHostCycle = 0;
                this.cyclesDue = 0;
                this.onAnimationFrame = this.onAnimationFrame.bind(this);

                this.inputController = null;
                this.heldInputs = new Map();
            }

            flushSave() {
                this.mmu.mbc?.flushSave?.();
            }

            loadRom(romData) {
                this.flushSave();
                const previousCartridge = this.mmu.mbc;
                const checksum = romSha256(romData);
                this.mmu.loadRom(romData, undefined, undefined, detectHardwareMode(romData, this.model), checksum);
                this.speedSwitchDots = 0;
                this.timer.reset();
                if (previousCartridge) {
                    this.apu.dispose();
                    this.apu = new APU(this.mmu);
                    this.mmu.apu = this.apu;
                }
                this.cpu.reset(romData, this.hardwareMode);
                this.ppu.reset();
                this.releaseInputs();
                // The CGB compatibility boot ROM deselects both groups after reading the keypad.
                this.joypad.writeByte(this.hardwareMode === 'CGB-DMG' ? 0x30 : 0);
                this.cyclesDue = 0;
                if (this.isRunning) this.lastHostCycle = millisecondsToCycles(performance.now());

                currentRomChecksum = checksum;
                console.log("Emulator initialized and ROM loaded.");
            }

            run() {
                if(this.isRunning) return;
                this.isRunning = true;
                this.setupInput();
                this.lastHostCycle = millisecondsToCycles(performance.now());
                this.animationFrameId = requestAnimationFrame(this.onAnimationFrame);
            }

            stop() {
                this.flushSave();
                this.isRunning = false;
                this.inputController?.abort();
                this.inputController = null;
                this.releaseInputs();
                if (this.animationFrameId != null) {
                    cancelAnimationFrame(this.animationFrameId);
                    this.animationFrameId = null;
                }
                console.log("Emulation angehalten.");
            }

            dispose() {
                this.stop(); // A failed save keeps the running session and its audio intact.
                return this.apu.dispose();
            }

            setRumble(isOn) {
                if (this.isRumbling === isOn) return;
                this.isRumbling = isOn;

                const gamepads = navigator.getGamepads ? navigator.getGamepads() : [];
                for (const gp of gamepads) {
                    if (gp && gp.vibrationActuator) {
                        if (isOn) {
                            gp.vibrationActuator.playEffect("dual-rumble", {
                                startDelay: 0,
                                duration: 200,
                                weakMagnitude: 1.0,
                                strongMagnitude: 1.0,
                            });
                        }
                    }
                }
            }


            onAnimationFrame(timestamp) {
                if (!this.isRunning) return;
                this.animationFrameId = null;
                // Convert absolute timestamps so rounding does not accumulate across callbacks.
                const hostCycle = Math.max(this.lastHostCycle, millisecondsToCycles(timestamp));
                const elapsedCycles = Math.min(hostCycle - this.lastHostCycle, MAX_CATCH_UP_CYCLES);
                this.lastHostCycle = hostCycle;
                if (elapsedCycles > 0) this.frame(elapsedCycles);
                if (this.isRunning && this.animationFrameId === null) {
                    this.animationFrameId = requestAnimationFrame(this.onAnimationFrame);
                }
            }

            toggleDoubleSpeed() {
                if (this.hardwareMode !== 'CGB' || !this.prepareSpeedSwitch) return false;

                // STOP resets DIV and pauses CPU execution while the LCD clock continues.
                this.timer.writeRegister(DIV, 0);
                this.speedSwitchDots = this.doubleSpeed ? SPEED_SWITCH_T_CYCLES / 2 : SPEED_SWITCH_T_CYCLES;
                this.doubleSpeed = !this.doubleSpeed;
                this.prepareSpeedSwitch = false;
                return true;
            }

            advanceDots(dots) {
                this.mmu.stepVramDma(dots);
                this.ppu.step(dots);
                this.apu.step(dots);
                this.elapsedDots += dots;
            }

            advanceMachineCycle() {
                this.mmu.step(4);
                // Advance the oscillators before applying a sequencer clock at the end of the cycle.
                this.advanceDots(this.doubleSpeed ? 2 : 4);
                this.timer.step(4);
            }

            advanceComponents(cycles) {
                for (; cycles > 0; cycles -= 4) {
                    // An HBlank may have started between two bus cycles of one instruction.
                    while (this.mmu.hdmaBlockDots > 0) this.advanceMachineCycle();
                    this.advanceMachineCycle();
                }
            }

            frame(elapsedCycles = CYCLES_PER_FRAME) {
                if (!this.isRunning) return;

                // Keep the last instruction's overshoot for the next time slice.
                this.cyclesDue += elapsedCycles;
                while (this.cyclesDue > 0 && this.isRunning) {
                    this.elapsedDots = 0;
                    if (this.speedSwitchDots > 0) {
                        const dots = Math.min(this.speedSwitchDots, this.doubleSpeed ? 2 : 4);
                        this.speedSwitchDots -= dots;
                        this.advanceDots(dots);
                    } else if (this.mmu.hdmaBlockDots > 0) {
                        this.advanceMachineCycle();
                    } else {
                        this.cpu.step();
                    }
                    this.cyclesDue -= this.elapsedDots;
                }
                emulatorHooks.updateDebugInfo(this.cpu);
            }

            releaseInputs() {
                for (const key of this.heldInputs.keys()) this.joypad.keyUp(key);
                this.heldInputs.clear();
            }

            setupInput() {
                this.inputController = new AbortController();
                const { signal } = this.inputController;
                const keyMap = {
                    'ArrowUp': 'UP', 'ArrowDown': 'DOWN', 'ArrowLeft': 'LEFT', 'ArrowRight': 'RIGHT',
                    'KeyW': 'UP', 'KeyS': 'DOWN', 'KeyA': 'LEFT', 'KeyD': 'RIGHT',
                    'KeyZ': 'A', 'KeyY': 'A', 'KeyX': 'B', 'KeyJ': 'A', 'KeyK': 'B',
                    'Enter': 'START', 'ShiftRight': 'SELECT'
                };

                const press = (key, source) => {
                    if (!this.heldInputs.has(key)) {
                        this.heldInputs.set(key, new Set());
                        this.joypad.keyDown(key);
                    }
                    this.heldInputs.get(key).add(source);
                };
                const release = (key, source) => {
                    const sources = this.heldInputs.get(key);
                    if (sources?.delete(source) && sources.size === 0) {
                        this.heldInputs.delete(key);
                        this.joypad.keyUp(key);
                    }
                };

                window.addEventListener('keydown', event => {
                    const key = keyMap[event.code];
                    if (key) {
                        event.preventDefault();
                        press(key, event.code);
                    }
                }, { signal });
                window.addEventListener('keyup', event => {
                    const key = keyMap[event.code];
                    if (key) {
                        event.preventDefault();
                        release(key, event.code);
                    }
                }, { signal });
                window.addEventListener('blur', () => this.releaseInputs(), { signal });

                for (const button of document.querySelectorAll('.button, .button-overlay')) {
                    const key = button.dataset.key;
                    if (!key) continue;

                    button.addEventListener('mousedown', () => press(key, 'mouse'), { signal });
                    button.addEventListener('mouseup', () => release(key, 'mouse'), { signal });
                    button.addEventListener('mouseleave', () => release(key, 'mouse'), { signal });

                    button.addEventListener('touchstart', event => {
                        event.preventDefault();
                        for (const touch of event.changedTouches) {
                            if (touch.target === event.target) press(key, touch.identifier);
                        }
                    }, { signal, passive: false });
                    const releaseTouches = event => {
                        for (const touch of event.changedTouches) release(key, touch.identifier);
                    };
                    button.addEventListener('touchend', releaseTouches, { signal });
                    button.addEventListener('touchcancel', releaseTouches, { signal });
                }
            }
        }

