import HADevice from './base'
import { Device as Thinq2Device } from '../thinq2/device'
import { type Connection } from '../homeassistant'
import { type Metadata } from '../thinq'
import { allowExtendedType } from '@/util/casting'
import AABBDevice from './aabb_device'
import { Enum } from '@/util/enum'

// LG WXL-1014W 14 kg front-load washing machine — matched on modelId "F0L9DYP_EAP"
// (ThinQ2, deviceType 201, "TopGun2 WO_Steam", protocolVer 7, RTK_RTL8711am).
//
// Same AABB protocol family as F3L2CYU__ / F3P2CYUBE__ / F3P3CYK2_, with a 36-byte status block
// (leading 0x00 + 35-byte record led by a 0x22 marker):
//   0xEC   status frame, 74-byte body: 0x20 0xEC + 36B previous record + 36B current record
//   0xEB   single-record status frame, 38-byte body: 0x20 0xEB + 36B current record (reply to F0ED)
//   0xE2   post-cycle replay; ignored
//   0xBD / 0xCD  full status dump / idle keepalive (~409-480 bytes); ignored
//   0x31, 0x72, 0xD8  identity / heartbeat frames; ignored
//
// All field offsets, enum values, dial courses, option bits, and F024/F026 control commands below
// were verified live against a physical WXL-1014W (full wash cycle from Washing -> Rinsing ->
// Spinning -> End -> Off, all 12 dial positions, panel option toggles, and bridge-mode ThinQ app
// Start/Pause/Power-Off commands) and cross-checked against the appliance's modelJson.

const STATUS_LENGTH = 36
const RECORD_MARKER = 0x22

// Status query captured verbatim from LG's cloud (AA12F0ED1121010000001804131400005ABB).
const STATUS_REQUEST = 'F0ED112101000000180413140000'

// Offsets relative to the record's 0x22 marker (rec[0]).
const STATE_OFFSET = 1
const REMAIN_HOUR_OFFSET = 2
const REMAIN_MIN_OFFSET = 3
const INITIAL_HOUR_OFFSET = 4
const INITIAL_MIN_OFFSET = 5
const COURSE_OFFSET = 6
const ERROR_OFFSET = 7
const SOIL_OFFSET = 8
const SPIN_OFFSET = 9
const TEMP_OFFSET = 10
const RINSE_OFFSET = 11
const RESERVE_HOUR_OFFSET = 13
const RESERVE_MIN_OFFSET = 14
const OPTS1_OFFSET = 15
const OPTS2_OFFSET = 16
const OPTS3_OFFSET = 17
const ENERGY_OFFSET = 18 // 16-bit big-endian Wh used by the cycle
const PRESTATE_OFFSET = 20
const TUB_CLEAN_COUNT_OFFSET = 22
const LOAD_LEVEL_OFFSET = 24

const OPT1_CREASE_CARE = 0x01
const OPT1_CHILD_LOCK = 0x08
const OPT1_STEAM = 0x10
const OPT1_REMOTE_START = 0x20

const OPT2_DOOR_LOCK = 0x04
const OPT2_TURBO_CLEAN = 0x80

const OPT3_AI_DD = 0x40

const STATE_OFF = 0x00
const STATE_END = 0x3c

// modelJson MonitoringValue.state (wire bytes match enum indices verbatim).
const STATUS = Enum.of({
    Off: 0,
    Standby: [5, 83], // 83 = FROZEN_PREVENT_INITIAL
    Paused: [6, 85], // 85 = FROZEN_PREVENT_PAUSE
    Error: 7, // ERROR_AUTO_OFF
    Delayed: 10,
    Detecting: 20,
    Filling: 21, // ADD_DRAIN
    'Detergent amount': 22,
    Washing: [23, 84], // 84 = FROZEN_PREVENT_RUNNING
    'Pre-wash': 24,
    Rinsing: 30,
    'Rinse hold': 31,
    Spinning: 40,
    Drying: 50,
    End: 60,
    Refreshing: 61,
    'Audible diagnosis': 101,
})

// All 12 physical dial positions (0x01..0x0C), read clockwise from bottom-left on the WXL-1014W
// panel and verified against modelJson ApCourse defaults. 0x00 is the idle/off no-selection sentinel.
const COURSE = Enum.of({
    'Not selected': 0x00,
    'Tub Clean': 0x01,
    'Allergy Care': 0x02,
    Hygiene: 0x03,
    'Baby Care': 0x04,
    'Stain Care': 0x05,
    Cotton: 0x06,
    Delicates: 0x07,
    Sportswear: 0x08,
    Duvet: 0x09,
    'Speed Wash': 0x0a,
    'Rinse + Spin': 0x0b,
    'Download Cycle': 0x0c,
})

// Panel "Wash" (modelJson soilWash). 'None' is avoided because HA's MQTT integration treats it specially.
const SOIL = Enum.of({
    'Not selected': 0,
    Light: 1,
    Medium: 2,
    Heavy: 3,
    'Pre Wash': 4,
    Soak: 5,
})

const SPIN = Enum.of({
    'Not selected': 0,
    'Extra Low': 1,
    Low: 2,
    Medium: 3,
    High: 4,
    'Extra High': 5,
})

const TEMP = Enum.of({
    'Not selected': 0,
    Cold: 1,
    '30°C': 2,
    '40°C': 3,
    '60°C': 4,
    '95°C': 5,
})

const RINSE = Enum.of({
    'Not selected': 0,
    '1': 1,
    '2': 2,
    '3': 3,
    '4': 4,
    '5': 5,
})

// modelJson MonitoringValue.error
const ERROR = Enum.of({
    'dE2 - Door Open': 1,
    'IE - Water Inlet': 2,
    'OE - Drain': 3,
    'UE - Unbalance': 4,
    'FE - Overflow': 5,
    'PE - Water Pressure': 6,
    'tE - Thermistor': 7,
    'LE - Motor Locked': 8,
    CE: 9,
    dHE: 10,
    'PF - Power Failure': 11,
    'FF - Freeze': 12,
    dCE: 13,
    'EE - EEPROM': 15,
    PS: 16,
    'dE1 - Door Open/Close': 17,
    'LOE - Lid Open': 18,
})

export default class Device extends AABBDevice {
    private lastCourse = 0
    private lastSoil = 0
    private lastSpin = 0
    private lastTemp = 0
    private lastRinse = 0
    private lastReserveHour = 0
    private lastReserveMin = 0
    private lastOpts1 = 0
    private lastOpts2 = 0

    // Staged settings sent in the F026 Start command. Synced from the washer's
    // live status unless the user has overridden any setting in HA.
    private pendingCourse = 0
    private pendingSoil = 0
    private pendingSpin = 0
    private pendingTemp = 0
    private pendingRinse = 0
    private pendingReserveHour = 0
    private pendingReserveMin = 0
    private pendingOpts1 = 0
    private pendingOpts2 = 0
    private pendingDirty = false

    constructor(HA: Connection, thinq: Thinq2Device, meta: Metadata) {
        super(HA, thinq, false)
        this.setConfig(
            allowExtendedType({
                ...HADevice.config(meta, { name: 'LG Washer' }),
                components: {
                    power: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-power',
                        state_topic: '$this/power',
                        name: 'Power',
                        icon: 'mdi:washing-machine',
                        device_class: 'running',
                    },
                    status: {
                        platform: 'sensor',
                        unique_id: '$deviceid-status',
                        state_topic: '$this/status',
                        name: 'Status',
                        icon: 'mdi:state-machine',
                        device_class: 'enum',
                        options: STATUS.options,
                    },
                    pre_state: {
                        platform: 'sensor',
                        unique_id: '$deviceid-pre_state',
                        state_topic: '$this/pre_state',
                        name: 'Previous status',
                        icon: 'mdi:history',
                        device_class: 'enum',
                        options: STATUS.options,
                        entity_category: 'diagnostic',
                    },
                    run_completed: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-run_completed',
                        state_topic: '$this/run_completed',
                        name: 'Run completed',
                        icon: 'mdi:check-circle',
                    },
                    error_state: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-error_state',
                        state_topic: '$this/error_state',
                        name: 'Error state',
                        icon: 'mdi:alert-circle-outline',
                        device_class: 'problem',
                        entity_category: 'diagnostic',
                    },
                    error_message: {
                        platform: 'sensor',
                        unique_id: '$deviceid-error_message',
                        state_topic: '$this/error_message',
                        name: 'Error message',
                        icon: 'mdi:alert-circle-outline',
                        entity_category: 'diagnostic',
                    },
                    course: {
                        platform: 'sensor',
                        unique_id: '$deviceid-course',
                        state_topic: '$this/course',
                        name: 'Course',
                        icon: 'mdi:pin-outline',
                        device_class: 'enum',
                        options: COURSE.options,
                    },
                    remaining_time: {
                        platform: 'sensor',
                        unique_id: '$deviceid-remaining_time',
                        state_topic: '$this/remaining_time',
                        name: 'Remaining time',
                        icon: 'mdi:timer-outline',
                        device_class: 'duration',
                        unit_of_measurement: 'min',
                    },
                    initial_time: {
                        platform: 'sensor',
                        unique_id: '$deviceid-initial_time',
                        state_topic: '$this/initial_time',
                        name: 'Initial time',
                        icon: 'mdi:timer-sand',
                        device_class: 'duration',
                        unit_of_measurement: 'min',
                    },
                    reserve_time: {
                        platform: 'sensor',
                        unique_id: '$deviceid-reserve_time',
                        state_topic: '$this/reserve_time',
                        name: 'Delay End time remaining',
                        icon: 'mdi:clock-outline',
                        device_class: 'duration',
                        unit_of_measurement: 'min',
                    },
                    soil: {
                        platform: 'sensor',
                        unique_id: '$deviceid-soil',
                        state_topic: '$this/soil',
                        name: 'Wash level',
                        icon: 'mdi:liquid-spot',
                        device_class: 'enum',
                        options: SOIL.options,
                    },
                    spin: {
                        platform: 'sensor',
                        unique_id: '$deviceid-spin',
                        state_topic: '$this/spin',
                        name: 'Spin',
                        icon: 'mdi:autorenew',
                        device_class: 'enum',
                        options: SPIN.options,
                    },
                    temp: {
                        platform: 'sensor',
                        unique_id: '$deviceid-temp',
                        state_topic: '$this/temp',
                        name: 'Temperature',
                        icon: 'mdi:thermometer',
                        device_class: 'enum',
                        options: TEMP.options,
                    },
                    rinse: {
                        platform: 'sensor',
                        unique_id: '$deviceid-rinse',
                        state_topic: '$this/rinse',
                        name: 'Rinse',
                        icon: 'mdi:water-sync',
                        device_class: 'enum',
                        options: RINSE.options,
                    },
                    steam: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-steam',
                        state_topic: '$this/steam',
                        name: 'Steam',
                        icon: 'mdi:kettle-steam',
                    },
                    turbo_clean: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-turbo_clean',
                        state_topic: '$this/turbo_clean',
                        name: 'TurboClean',
                        icon: 'mdi:rocket-launch',
                    },
                    crease_care: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-crease_care',
                        state_topic: '$this/crease_care',
                        name: 'Crease Care',
                        icon: 'mdi:tumble-dryer',
                    },
                    remote_start: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-remote_start',
                        state_topic: '$this/remote_start',
                        name: 'Remote Start',
                        icon: 'mdi:cellphone-wireless',
                    },
                    child_lock: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-child_lock',
                        state_topic: '$this/child_lock',
                        name: 'Child lock',
                        icon: 'mdi:account-lock',
                    },
                    door_lock: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-door_lock',
                        state_topic: '$this/door_lock',
                        name: 'Door lock',
                        icon: 'mdi:lock',
                        entity_category: 'diagnostic',
                    },
                    ai_dd: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-ai_dd',
                        state_topic: '$this/ai_dd',
                        name: 'AI DD',
                        icon: 'mdi:brain',
                        entity_category: 'diagnostic',
                    },
                    load_level: {
                        platform: 'sensor',
                        unique_id: '$deviceid-load_level',
                        state_topic: '$this/load_level',
                        name: 'Load level',
                        icon: 'mdi:weight',
                        state_class: 'measurement',
                        entity_category: 'diagnostic',
                    },
                    tub_clean_count: {
                        platform: 'sensor',
                        unique_id: '$deviceid-tub_clean_count',
                        state_topic: '$this/tub_clean_count',
                        name: 'Washes since Tub Clean',
                        icon: 'mdi:counter',
                        entity_category: 'diagnostic',
                    },
                    energy: {
                        platform: 'sensor',
                        unique_id: '$deviceid-energy',
                        state_topic: '$this/energy',
                        name: 'Energy',
                        icon: 'mdi:lightning-bolt',
                        device_class: 'energy',
                        unit_of_measurement: 'Wh',
                        state_class: 'total_increasing',
                    },
                    start: {
                        platform: 'button',
                        unique_id: '$deviceid-start',
                        command_topic: '$this/start/set',
                        payload_press: 'PRESS',
                        name: 'Start',
                        icon: 'mdi:play',
                        availability: [
                            {
                                topic: '$this/remote_start',
                                payload_available: 'ON',
                                payload_not_available: 'OFF',
                            },
                        ],
                    },
                    set_course: {
                        platform: 'select',
                        unique_id: '$deviceid-set_course',
                        state_topic: '$this/set_course',
                        command_topic: '$this/set_course/set',
                        name: 'Course (set)',
                        icon: 'mdi:pin-outline',
                        options: COURSE.options.filter((o) => o !== 'Not selected' && o !== 'Tub Clean'),
                    },
                    set_soil: {
                        platform: 'select',
                        unique_id: '$deviceid-set_soil',
                        state_topic: '$this/set_soil',
                        command_topic: '$this/set_soil/set',
                        name: 'Wash level (set)',
                        icon: 'mdi:liquid-spot',
                        options: SOIL.options,
                    },
                    set_spin: {
                        platform: 'select',
                        unique_id: '$deviceid-set_spin',
                        state_topic: '$this/set_spin',
                        command_topic: '$this/set_spin/set',
                        name: 'Spin (set)',
                        icon: 'mdi:autorenew',
                        options: SPIN.options,
                    },
                    set_temp: {
                        platform: 'select',
                        unique_id: '$deviceid-set_temp',
                        state_topic: '$this/set_temp',
                        command_topic: '$this/set_temp/set',
                        name: 'Temperature (set)',
                        icon: 'mdi:thermometer',
                        options: TEMP.options,
                    },
                    set_rinse: {
                        platform: 'select',
                        unique_id: '$deviceid-set_rinse',
                        state_topic: '$this/set_rinse',
                        command_topic: '$this/set_rinse/set',
                        name: 'Rinse (set)',
                        icon: 'mdi:water-sync',
                        options: RINSE.options,
                    },
                    set_delay_end: {
                        platform: 'number',
                        unique_id: '$deviceid-set_delay_end',
                        state_topic: '$this/set_delay_end',
                        command_topic: '$this/set_delay_end/set',
                        name: 'Delay end (set)',
                        icon: 'mdi:clock-outline',
                        unit_of_measurement: 'h',
                        min: 0,
                        max: 19,
                        step: 1,
                        mode: 'box',
                    },
                    set_steam: {
                        platform: 'switch',
                        unique_id: '$deviceid-set_steam',
                        state_topic: '$this/set_steam',
                        command_topic: '$this/set_steam/set',
                        name: 'Steam (set)',
                        icon: 'mdi:kettle-steam',
                    },
                    set_turbo_clean: {
                        platform: 'switch',
                        unique_id: '$deviceid-set_turbo_clean',
                        state_topic: '$this/set_turbo_clean',
                        command_topic: '$this/set_turbo_clean/set',
                        name: 'TurboClean (set)',
                        icon: 'mdi:rocket-launch',
                    },
                    set_crease_care: {
                        platform: 'switch',
                        unique_id: '$deviceid-set_crease_care',
                        state_topic: '$this/set_crease_care',
                        command_topic: '$this/set_crease_care/set',
                        name: 'Crease Care (set)',
                        icon: 'mdi:tumble-dryer',
                    },
                    pause: {
                        platform: 'button',
                        unique_id: '$deviceid-pause',
                        command_topic: '$this/pause/set',
                        payload_press: 'PRESS',
                        name: 'Pause',
                        icon: 'mdi:pause-circle-outline',
                        availability: [
                            {
                                topic: '$this/power',
                                payload_available: 'ON',
                                payload_not_available: 'OFF',
                            },
                        ],
                    },
                    power_off: {
                        platform: 'button',
                        unique_id: '$deviceid-power_off',
                        command_topic: '$this/power_off/set',
                        payload_press: 'PRESS',
                        name: 'Power off',
                        icon: 'mdi:power-off',
                        availability: [
                            {
                                topic: '$this/power',
                                payload_available: 'ON',
                                payload_not_available: 'OFF',
                            },
                        ],
                    },
                },
            }),
        )
    }

    start() {
        this.send(Buffer.from(STATUS_REQUEST, 'hex'))
    }

    setProperty(prop: string, mqttValue: string) {
        if (prop === 'set_course') {
            if (mqttValue === 'Tub Clean') return
            const code = COURSE.unmap(mqttValue)
            if (code === undefined || code === 0) return
            this.pendingCourse = code
            this.pendingDirty = true
            this.publishPending()
            return
        }
        if (prop === 'set_soil') {
            const code = SOIL.unmap(mqttValue)
            if (code === undefined) return
            this.pendingSoil = code
            this.pendingDirty = true
            this.publishPending()
            return
        }
        if (prop === 'set_spin') {
            const code = SPIN.unmap(mqttValue)
            if (code === undefined) return
            this.pendingSpin = code
            this.pendingDirty = true
            this.publishPending()
            return
        }
        if (prop === 'set_temp') {
            const code = TEMP.unmap(mqttValue)
            if (code === undefined) return
            this.pendingTemp = code
            this.pendingDirty = true
            this.publishPending()
            return
        }
        if (prop === 'set_rinse') {
            const code = RINSE.unmap(mqttValue)
            if (code === undefined) return
            this.pendingRinse = code
            this.pendingDirty = true
            this.publishPending()
            return
        }
        if (prop === 'set_delay_end') {
            const hours = Math.round(Number(mqttValue))
            if (!Number.isFinite(hours) || hours < 0 || hours > 19) return
            this.pendingReserveHour = hours
            this.pendingReserveMin = 0
            this.pendingDirty = true
            this.publishPending()
            return
        }
        if (prop === 'set_steam') {
            if (mqttValue !== 'ON' && mqttValue !== 'OFF') return
            this.pendingOpts1 = mqttValue === 'ON' ? this.pendingOpts1 | OPT1_STEAM : this.pendingOpts1 & ~OPT1_STEAM
            this.pendingDirty = true
            this.publishPending()
            return
        }
        if (prop === 'set_crease_care') {
            if (mqttValue !== 'ON' && mqttValue !== 'OFF') return
            this.pendingOpts1 =
                mqttValue === 'ON' ? this.pendingOpts1 | OPT1_CREASE_CARE : this.pendingOpts1 & ~OPT1_CREASE_CARE
            this.pendingDirty = true
            this.publishPending()
            return
        }
        if (prop === 'set_turbo_clean') {
            if (mqttValue !== 'ON' && mqttValue !== 'OFF') return
            this.pendingOpts2 =
                mqttValue === 'ON' ? this.pendingOpts2 | OPT2_TURBO_CLEAN : this.pendingOpts2 & ~OPT2_TURBO_CLEAN
            this.pendingDirty = true
            this.publishPending()
            return
        }

        if (mqttValue !== 'PRESS' && mqttValue !== '') return

        if (prop === 'power_off') {
            // Captured verbatim from LG's cloud: AA09F0240101009CBB
            this.send(Buffer.from('F024010100', 'hex'))
        } else if (prop === 'pause') {
            // Captured verbatim from LG's cloud: AA09F02404010099BB
            this.send(Buffer.from('F024040100', 'hex'))
        } else if (prop === 'start') {
            const course = this.pendingCourse || this.lastCourse
            if (course === 0) return
            // Captured verbatim from LG's cloud (Cotton/Medium/ExtraLow/30C/Rinse3/CreaseCare+RemoteStart):
            // AA1BF026 06 02 01 02 03 00 00 21 00 20 05 00000000000000000000 7ABB
            this.send(
                Buffer.from([
                    0xf0,
                    0x26,
                    course,
                    this.pendingSoil,
                    this.pendingSpin,
                    this.pendingTemp,
                    this.pendingRinse,
                    this.pendingReserveHour,
                    this.pendingReserveMin,
                    this.pendingOpts1 | OPT1_REMOTE_START,
                    this.pendingOpts2 & OPT2_TURBO_CLEAN,
                    0x20,
                    0x05,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                ]),
            )
            this.pendingDirty = false
        }
    }

    private publishPending() {
        if (this.pendingCourse > 0) {
            this.publishProperty('set_course', COURSE.map(this.pendingCourse))
        }
        this.publishProperty('set_soil', SOIL.map(this.pendingSoil))
        this.publishProperty('set_spin', SPIN.map(this.pendingSpin))
        this.publishProperty('set_temp', TEMP.map(this.pendingTemp))
        this.publishProperty('set_rinse', RINSE.map(this.pendingRinse))
        this.publishProperty('set_delay_end', this.pendingReserveHour)
        this.publishProperty('set_steam', (this.pendingOpts1 & OPT1_STEAM) !== 0 ? 'ON' : 'OFF')
        this.publishProperty('set_crease_care', (this.pendingOpts1 & OPT1_CREASE_CARE) !== 0 ? 'ON' : 'OFF')
        this.publishProperty('set_turbo_clean', (this.pendingOpts2 & OPT2_TURBO_CLEAN) !== 0 ? 'ON' : 'OFF')
    }

    processAABB(buf: Buffer) {
        this.processCommonStatus(buf, 0x20, STATUS_LENGTH, this.processStatus)
    }

    private processStatus(status: Buffer) {
        const rec = status.subarray(1)
        if (rec[0] !== RECORD_MARKER) return

        const state = rec[STATE_OFFSET]
        const isOff = state === STATE_OFF
        const isEnd = state === STATE_END

        const prevCourse = this.lastCourse
        this.lastCourse = rec[COURSE_OFFSET]
        this.lastSoil = rec[SOIL_OFFSET]
        this.lastSpin = rec[SPIN_OFFSET]
        this.lastTemp = rec[TEMP_OFFSET]
        this.lastRinse = rec[RINSE_OFFSET]
        this.lastReserveHour = rec[RESERVE_HOUR_OFFSET]
        this.lastReserveMin = rec[RESERVE_MIN_OFFSET]
        this.lastOpts1 = rec[OPTS1_OFFSET]
        this.lastOpts2 = rec[OPTS2_OFFSET]

        const dialChanged = this.lastCourse !== 0 && this.lastCourse !== prevCourse
        if (this.lastCourse !== 0 && (!this.pendingDirty || dialChanged)) {
            this.pendingCourse = this.lastCourse
            this.pendingSoil = this.lastSoil
            this.pendingSpin = this.lastSpin
            this.pendingTemp = this.lastTemp
            this.pendingRinse = this.lastRinse
            this.pendingReserveHour = this.lastReserveHour
            this.pendingReserveMin = this.lastReserveMin
            this.pendingOpts1 = this.lastOpts1
            this.pendingOpts2 = this.lastOpts2
            this.pendingDirty = false
            this.publishPending()
        }

        this.publishProperty('power', isOff ? 'OFF' : 'ON')
        this.publishProperty('status', STATUS.map(state))
        this.publishProperty('pre_state', STATUS.map(rec[PRESTATE_OFFSET]))
        this.publishProperty('run_completed', isEnd ? 'ON' : 'OFF')
        this.publishError(rec[ERROR_OFFSET])

        this.publishProperty('course', COURSE.map(this.lastCourse))
        this.publishProperty('remaining_time', isOff ? 0 : rec[REMAIN_HOUR_OFFSET] * 60 + rec[REMAIN_MIN_OFFSET])
        this.publishProperty('initial_time', isOff ? 0 : rec[INITIAL_HOUR_OFFSET] * 60 + rec[INITIAL_MIN_OFFSET])
        this.publishProperty('reserve_time', isOff ? 0 : this.lastReserveHour * 60 + this.lastReserveMin)
        this.publishProperty('soil', SOIL.map(this.lastSoil))
        this.publishProperty('spin', SPIN.map(this.lastSpin))
        this.publishProperty('temp', TEMP.map(this.lastTemp))
        this.publishProperty('rinse', RINSE.map(this.lastRinse))

        this.publishProperty('steam', (this.lastOpts1 & OPT1_STEAM) !== 0 ? 'ON' : 'OFF')
        this.publishProperty('crease_care', (this.lastOpts1 & OPT1_CREASE_CARE) !== 0 ? 'ON' : 'OFF')
        this.publishProperty('child_lock', (this.lastOpts1 & OPT1_CHILD_LOCK) !== 0 ? 'ON' : 'OFF')
        this.publishProperty('remote_start', (this.lastOpts1 & OPT1_REMOTE_START) !== 0 ? 'ON' : 'OFF')

        this.publishProperty('turbo_clean', (this.lastOpts2 & OPT2_TURBO_CLEAN) !== 0 ? 'ON' : 'OFF')
        this.publishProperty('door_lock', (this.lastOpts2 & OPT2_DOOR_LOCK) !== 0 ? 'ON' : 'OFF')
        this.publishProperty('ai_dd', (rec[OPTS3_OFFSET] & OPT3_AI_DD) !== 0 ? 'ON' : 'OFF')

        this.publishProperty('energy', rec.readUInt16BE(ENERGY_OFFSET))
        this.publishProperty('tub_clean_count', rec[TUB_CLEAN_COUNT_OFFSET])
        this.publishProperty('load_level', rec[LOAD_LEVEL_OFFSET])
    }

    private publishError(code: number) {
        this.publishProperty('error_state', code === 0 ? 'OFF' : 'ON')
        this.publishProperty(
            'error_message',
            code === 0
                ? '-'
                : (ERROR.map(code) ?? `Unknown error (0x${code.toString(16).padStart(2, '0').toUpperCase()})`),
        )
    }
}
