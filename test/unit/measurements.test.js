"use strict";

const assert = require("node:assert/strict");
const { MeasurementSender, convertUnit, expectedUnit } = require("../../lib/measurements");

const MINUTE = 60 * 1000;
const EOS_KEYS = ["bat1-soc-factor", "bat1-power-l1-w", "date_time", "load0_emr", "room"];
const EOS_SETTINGS = { load_emr_keys: ["load0_emr"], grid_import_emr_keys: null, channels: { heatpump: { unit: "Wh" } } };

/** Sender with one or more mappings, a fake ioBroker and a fake EOS */
function setup(mappings) {
    const states = {};
    const objects = {};
    const log = [];
    const sent = [];
    const eos = { keys: EOS_KEYS, error: null };
    const adapter = {
        getForeignStateAsync: async id => states[id] ?? null,
        getForeignObjectAsync: async id => objects[id] ?? null,
        log: { debug() {}, info: text => log.push(`info ${text}`), warn: text => log.push(`warn ${text}`) },
    };
    const request = async (method, path, body) => {
        if (eos.error) throw eos.error;
        if (path === "/v1/config/measurement") return EOS_SETTINGS;
        if (path === "/v1/measurement/keys") return eos.keys;
        assert.equal(`${method} ${path}`, "PUT /v1/measurement/data");
        const { start_datetime: time, ...values } = body;
        assert.ok(Math.abs(Date.now() - Date.parse(time)) < MINUTE);
        sent.push(values);
        return null;
    };
    const set = (id, val, { unit, ageMs = 0, ...state } = {}) => {
        states[id] = { val, ack: true, q: 0, ts: Date.now() - ageMs, from: "system.adapter.modbus.0", ...state };
        objects[id] = { type: "state", common: { unit } };
    };
    states["system.adapter.modbus.0.alive"] = { val: true };
    return { sender: new MeasurementSender(adapter, request, mappings), states, objects, log, sent, eos, set };
}

const SOC = { source: "modbus.0.soc", key: "bat1-soc-factor" };
const METER = { source: "modbus.0.meter", key: "load0_emr" };

describe("units", () => {
    it("knows the unit of the EOS keys", () => {
        assert.equal(expectedUnit("bat1-soc-factor", EOS_SETTINGS), "factor");
        assert.equal(expectedUnit("bat1-power-l1-w", EOS_SETTINGS), "W");
        assert.equal(expectedUnit("heatpump_power_w", EOS_SETTINGS), "W");
        assert.equal(expectedUnit("load0_emr", EOS_SETTINGS), "kWh");
        assert.equal(expectedUnit("heatpump", EOS_SETTINGS), "Wh");
        assert.equal(expectedUnit("room", EOS_SETTINGS), undefined);
        assert.equal(expectedUnit("load0_emr", {}), undefined);
    });

    it("converts only units that fit", () => {
        assert.equal(convertUnit(57, "%", "factor"), 0.57);
        assert.equal(convertUnit(12345678, "Wh", "kWh"), 12345.678);
        assert.equal(convertUnit(1.5, "MWh", "kWh"), 1500);
        assert.equal(convertUnit(1.5, "kW", "W"), 1500);
        assert.equal(convertUnit(21.5, "°C", "degC"), 21.5);
        assert.equal(convertUnit(3, "kWh", "kWh"), 3);
        assert.equal(convertUnit(3, undefined, "kWh"), 3);
        assert.equal(convertUnit(3, "°C", undefined), 3);
        assert.equal(convertUnit(3, "m³", "kWh"), undefined);
    });
});

describe("MeasurementSender", () => {
    it("sends confirmed and unconfirmed values in one request", async () => {
        const { sender, sent, set } = setup([SOC, METER]);
        set(SOC.source, 85, { unit: "%", ack: true });
        set(METER.source, "1234.5", { unit: "kWh", ack: false });
        await sender.send();
        assert.deepEqual(sent, [{ "bat1-soc-factor": [0.85], load0_emr: [1234.5] }]);
    });

    it("skips a meter with an incompatible unit and sends the other mappings", async () => {
        const { sender, sent, set, log } = setup([SOC, METER]);
        set(SOC.source, 85, { unit: "%" });
        set(METER.source, 1234, { unit: "m³" });
        await sender.send();
        assert.deepEqual(sent, [{ "bat1-soc-factor": [0.85] }]);
        assert.ok(log.some(line => line.includes("unit m³ cannot be converted to kWh")));
    });

    it("repeats an unchanged state of charge, but not a meter reading", async () => {
        const { sender, sent, set } = setup([SOC, METER]);
        set(SOC.source, 0.1, { ageMs: 60 * MINUTE });
        set(METER.source, 7);
        await sender.send();
        await sender.send();
        assert.deepEqual(sent, [{ "bat1-soc-factor": [0.1], load0_emr: [7] }, { "bat1-soc-factor": [0.1] }]);
    });

    it("sends a meter reading again if EOS did not get it", async () => {
        const { sender, sent, set, eos } = setup([METER]);
        set(METER.source, 7);
        eos.error = new Error("fetch failed");
        await assert.rejects(sender.send(), /fetch failed/);
        eos.error = null;
        await sender.send();
        assert.deepEqual(sent, [{ load0_emr: [7] }]);
    });

    it("repeats the reading of a meter that stands still before EOS sees a gap", async () => {
        const { sender, sent, set, states } = setup([METER]);
        set(METER.source, 7);
        await sender.send();
        states[METER.source].ts -= 140 * MINUTE;
        sender.sentReadings.set(METER.key, states[METER.source].ts);
        await sender.send();
        assert.equal(sent.length, 1);
        states[METER.source].ts -= 20 * MINUTE;
        sender.sentReadings.set(METER.key, states[METER.source].ts);
        await sender.send();
        assert.equal(sent.length, 2);
        states["system.adapter.modbus.0.alive"].val = false;
        await sender.send();
        assert.equal(sent.length, 2);
    });

    it("stops repeating when the source adapter is stopped or not connected", async () => {
        const { sender, sent, set, states, objects, log } = setup([SOC]);
        set(SOC.source, 50, { unit: "%", ageMs: 60 * MINUTE });
        states["modbus.0.info.connection"] = { val: false };
        await sender.send();
        states["modbus.0.info.connection"].val = true;
        states["system.adapter.modbus.0.alive"].val = false;
        await sender.send();
        assert.deepEqual(sent, []);
        assert.equal(log.length, 1);

        states["modbus.0.info.connection"].val = false;
        objects["system.adapter.modbus.0"] = { common: { mode: "schedule", enabled: true } };
        await sender.send();
        assert.deepEqual(sent, [{ "bat1-soc-factor": [0.5] }]);
        objects["system.adapter.modbus.0"].common.enabled = false;
        await sender.send();
        assert.equal(sent.length, 1);
    });

    it("skips values EOS cannot use and logs each problem once", async () => {
        const { sender, sent, set, log } = setup([SOC]);
        for (const [val, options] of [[null], [""], ["n/a"], [85], [-1, { unit: "%" }], [50, { unit: "%", q: 0x42 }]]) {
            set(SOC.source, val, options);
            await sender.send();
            await sender.send();
        }
        assert.deepEqual(sent, []);
        // null and "" are the same problem, 85 without unit and -1 % as well
        assert.equal(log.filter(line => line.startsWith("warn ")).length, 4);

        set(SOC.source, 0);
        await sender.send();
        assert.deepEqual(sent, [{ "bat1-soc-factor": [0] }]);
        assert.match(log.at(-1), /^info .*problem solved$/);
    });

    it("names the available keys when a key is unknown and still sends the others", async () => {
        const { sender, sent, set, log } = setup([{ ...SOC, key: "battery-soc" }, { ...SOC, key: "date_time" }, SOC]);
        set(SOC.source, 85, { unit: "%" });
        await sender.send();
        await sender.send();
        assert.deepEqual(sent, [{ "bat1-soc-factor": [0.85] }, { "bat1-soc-factor": [0.85] }]);
        const problem = "EOS does not know this measurement key, available: bat1-soc-factor, bat1-power-l1-w, load0_emr, room";
        assert.deepEqual(log, [`warn Measurement modbus.0.soc -> battery-soc: ${problem}`, `warn Measurement modbus.0.soc -> date_time: ${problem}`]);
    });

    it("sends the other values when the ID of one mapping is invalid", async () => {
        const { sender, sent, set, log } = setup([{ ...SOC, source: "modbus.0.power." }, SOC]);
        const read = sender.adapter.getForeignStateAsync;
        sender.adapter.getForeignStateAsync = async id => {
            if (id.endsWith(".")) throw new Error("invalid id");
            return read(id);
        };
        set(SOC.source, 0.85);
        await sender.send();
        assert.deepEqual(sent, [{ "bat1-soc-factor": [0.85] }]);
        assert.equal(log.length, 1);
    });
});
