import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import DUT from '@/cloud/devices/F0L9DYP_EAP'
import type { Metadata } from '@/cloud/thinq'
import { MockHAConnection, MockThinq2Device, buf } from '@/tests/helpers/mocks'

const DEVICE_ID = 'test-id'
const MODEL_ID = 'F0L9DYP_EAP'
const META: Metadata = {
    modelId: MODEL_ID,
    modelName: 'F0L9DYP_EAP',
    swVersion: '2.10.95',
}

// Real frames captured live from an LG WXL-1014W (14 kg Series XL Front Load Washer, AU).
const WASHING = buf(
    'AA4E20EC0022170031012B06000205040200000020860001CE143F27150200000000000402022D1E0022170030012B06000205040200000020860001CE143F27150200000000000402022D1E52BB',
)
const RINSING_EB = buf('AA2A20EB00221E0026012B06000005000200000020860001DD173F27150200000000000402022D1EBCBB')
const SPINNING = buf(
    'AA4E20EC0022280002012B06000005000000000020860002271E3F27150200000000000402022D1E0022280001012B060000050000000000208600022A1E3F27150200000000000402022D1ED3BB',
)
const END_LOCKED = buf(
    'AA4E20EC0022280001012B060000050000000000208600022A1E3F27150200000000000402022D1E00223C00000000000000000000000000000600022C283F28150000000000000402022D1E9ABB',
)
const END_UNLOCKED = buf(
    'AA4E20EC00223C00000000000000000000000000000600022C283F28150000000000000402022D1E00223C00000000000000000000000000000200022C283F28150000000000000402022D1E47BB',
)
const OFF_AFTER_END = buf(
    'AA4E20EC00223C00000000000000000000000000000200022C283F28150000000000000402022D1E00220000000000000000000000000000000200022C3C3F28150000000000000402022D1EB3BB',
)
const DIAL_COTTON_AIDD = buf(
    'AA4E20EC002205020202020500030304030000000002000000003F28150000000000000402022D1E002205003A003A0600020503020000000082400000003F28150000000000000402022D1E01BB',
)
const COTTON_STEAM_ON = buf(
    'AA4E20EC002205003A003A0600020503020000000082400000003F28150000000000000402022D1E002205020902090600020500020000001082000000003F28150000000000000402022D1EBABB',
)
const COTTON_CREASE_CHILDLOCK = buf(
    'AA4E20EC002205010F010F0600020102030000000102000000003F28150000000000000402022D1E002205010F010F0600020102030000000902000000003F28150000000000000402022D1E0FBB',
)
const COTTON_REMOTE_START_ARMED = buf(
    'AA4E20EC002205010F010F0600020102030000002102000000003F28150000000000000402022D1E002205010F010F0600020102030000002106000000003F28150000000000000402022D1EC3BB',
)

function makeDevice() {
    const ha = new MockHAConnection()
    const thinq = new MockThinq2Device(DEVICE_ID, META)
    const dev = new DUT(ha.asConnection(), thinq, META)
    return { ha, thinq, dev }
}

function feed(frames: Buffer[]) {
    const { ha, thinq } = makeDevice()
    for (const frame of frames) thinq.emit('data', frame)
    return ha.devices[DEVICE_ID].properties
}

describe(MODEL_ID, () => {
    test('sends status request on start', () => {
        const { thinq, dev } = makeDevice()
        dev.start()
        assert.deepEqual(
            thinq.outbox.map((b) => b.toString('hex')),
            ['aa12f0ed1121010000001804131400005abb'],
        )
    })

    test('decodes a full wash cycle through Washing, Rinsing, Spinning, End, and Off', () => {
        const { ha, thinq } = makeDevice()
        const props = () => ha.devices[DEVICE_ID].properties

        thinq.emit('data', WASHING)
        assert.equal(props().power, 'ON')
        assert.equal(props().status, 'Washing')
        assert.equal(props().pre_state, 'Detecting')
        assert.equal(props().run_completed, 'OFF')
        assert.equal(props().course, 'Cotton')
        assert.equal(props().remaining_time, 48)
        assert.equal(props().initial_time, 103)
        assert.equal(props().soil, 'Medium')
        assert.equal(props().spin, 'Extra High')
        assert.equal(props().temp, '60°C')
        assert.equal(props().rinse, '2')
        assert.equal(props().remote_start, 'ON')
        assert.equal(props().turbo_clean, 'ON')
        assert.equal(props().door_lock, 'ON')
        assert.equal(props().energy, 462)
        assert.equal(props().tub_clean_count, 39)
        assert.equal(props().load_level, 2)
        assert.equal(props().error_state, 'OFF')
        assert.equal(props().error_message, '-')

        thinq.emit('data', RINSING_EB)
        assert.equal(props().status, 'Rinsing')
        assert.equal(props().pre_state, 'Washing')
        assert.equal(props().remaining_time, 38)
        assert.equal(props().energy, 477)

        thinq.emit('data', SPINNING)
        assert.equal(props().status, 'Spinning')
        assert.equal(props().pre_state, 'Rinsing')
        assert.equal(props().remaining_time, 1)
        assert.equal(props().energy, 554)

        thinq.emit('data', END_LOCKED)
        assert.equal(props().power, 'ON')
        assert.equal(props().status, 'End')
        assert.equal(props().run_completed, 'ON')
        assert.equal(props().door_lock, 'ON')
        assert.equal(props().turbo_clean, 'OFF')
        assert.equal(props().energy, 556)
        assert.equal(props().tub_clean_count, 40)
        assert.equal(props().load_level, 0)

        thinq.emit('data', END_UNLOCKED)
        assert.equal(props().door_lock, 'OFF')

        thinq.emit('data', OFF_AFTER_END)
        assert.equal(props().power, 'OFF')
        assert.equal(props().status, 'Off')
        assert.equal(props().pre_state, 'End')
        assert.equal(props().run_completed, 'OFF')
        assert.equal(props().remaining_time, 0)
        assert.equal(props().initial_time, 0)
    })

    test('decodes panel options: AI DD, Steam, Crease Care, Child Lock, Remote Start, Door Lock', () => {
        let props = feed([DIAL_COTTON_AIDD])
        assert.equal(props.course, 'Cotton')
        assert.equal(props.ai_dd, 'ON')
        assert.equal(props.turbo_clean, 'ON')
        assert.equal(props.steam, 'OFF')

        props = feed([COTTON_STEAM_ON])
        assert.equal(props.steam, 'ON')
        assert.equal(props.ai_dd, 'OFF')
        assert.equal(props.remaining_time, 129)

        props = feed([COTTON_CREASE_CHILDLOCK])
        assert.equal(props.crease_care, 'ON')
        assert.equal(props.child_lock, 'ON')
        assert.equal(props.turbo_clean, 'OFF')
        assert.equal(props.remote_start, 'OFF')

        props = feed([COTTON_REMOTE_START_ARMED])
        assert.equal(props.crease_care, 'ON')
        assert.equal(props.child_lock, 'OFF')
        assert.equal(props.remote_start, 'ON')
        assert.equal(props.door_lock, 'ON')
    })

    test('sends exact captured Start, Pause, and Power-off commands', () => {
        const { thinq, dev } = makeDevice()
        thinq.emit('data', COTTON_REMOTE_START_ARMED)

        dev.setProperty('start', 'PRESS')
        dev.setProperty('pause', 'PRESS')
        dev.setProperty('power_off', 'PRESS')

        assert.deepEqual(
            thinq.outbox.map((b) => b.toString('hex')),
            ['aa1bf0260602010203000021002005000000000000000000007abb', 'aa09f02404010099bb', 'aa09f0240101009cbb'],
        )
    })

    test('stages custom wash settings and sends them in F026 Start command', () => {
        const { ha, thinq, dev } = makeDevice()
        thinq.emit('data', COTTON_REMOTE_START_ARMED)
        const props = () => ha.devices[DEVICE_ID].properties

        dev.setProperty('set_course', 'Speed Wash')
        dev.setProperty('set_soil', 'Heavy')
        dev.setProperty('set_spin', 'High')
        dev.setProperty('set_temp', '40°C')
        dev.setProperty('set_rinse', '2')
        dev.setProperty('set_delay_end', '3')
        dev.setProperty('set_steam', 'ON')
        dev.setProperty('set_turbo_clean', 'ON')
        dev.setProperty('set_crease_care', 'OFF')

        assert.equal(props().set_course, 'Speed Wash')
        assert.equal(props().set_soil, 'Heavy')
        assert.equal(props().set_spin, 'High')
        assert.equal(props().set_temp, '40°C')
        assert.equal(props().set_rinse, '2')
        assert.equal(props().set_delay_end, 3)
        assert.equal(props().set_steam, 'ON')
        assert.equal(props().set_turbo_clean, 'ON')
        assert.equal(props().set_crease_care, 'OFF')

        // Heartbeat with the same dial course must not overwrite staged edits.
        thinq.emit('data', COTTON_REMOTE_START_ARMED)
        assert.equal(props().set_course, 'Speed Wash')

        dev.setProperty('start', 'PRESS')
        const frame = thinq.outbox[0]
        // AA 1B F0 26 <course=0x0a> <soil=3> <spin=4> <temp=3> <rinse=2> <resH=3> <resM=0> <opts1=0x30> <opts2=0x80> ...
        assert.equal(frame[2], 0xf0)
        assert.equal(frame[3], 0x26)
        assert.equal(frame[4], 0x0a)
        assert.equal(frame[5], 0x03)
        assert.equal(frame[6], 0x04)
        assert.equal(frame[7], 0x03)
        assert.equal(frame[8], 0x02)
        assert.equal(frame[9], 0x03)
        assert.equal(frame[10], 0x00)
        assert.equal(frame[11], 0x30)
        assert.equal(frame[12], 0x80)
    })
})
