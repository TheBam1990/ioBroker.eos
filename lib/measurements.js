"use strict";

/** Before 0.5.0, EOS plans with an empty battery when the state of charge is older than 300 s, so one lost request must not matter */
const SEND_INTERVAL_MS = 2 * 60 * 1000;
/** Values older than this are only repeated while the instance that wrote them is still running */
const RECENT_MS = 5 * 60 * 1000;
/** By default EOS discards the energy between two meter readings that are more than 3 hours apart */
const REPEAT_READING_MS = 2.5 * 60 * 60 * 1000;

/** Units that can be converted into each other, with their size */
const UNIT_GROUPS = [
    { W: 1, kW: 1000, MW: 1000000 },
    { Wh: 1, kWh: 1000, MWh: 1000000 },
    { "%": 1, factor: 100 },
    { "°C": 1, degC: 1 },
];

/**
 * Unit in which EOS expects the values of a measurement key.
 *
 * @param {string} key EOS measurement key
 * @param {Record<string, any>} settings EOS configuration section "measurement"
 * @returns {string | undefined} the unit, or undefined if EOS does not define one
 */
function expectedUnit(key, settings) {
    const channel = settings.channels?.[key];
    if (channel) return channel.unit;
    if (Object.entries(settings).some(([name, keys]) => name.endsWith("_emr_keys") && keys?.includes(key))) return "kWh";
    if (key.endsWith("-soc-factor")) return "factor";
    if (/[-_]w$/.test(key)) return "W";
    return undefined;
}

/**
 * Convert a value to the unit EOS expects.
 *
 * @param {number} value value of the ioBroker state
 * @param {string | undefined} unit unit of the ioBroker state; without a unit the value is not changed
 * @param {string | undefined} expected unit from expectedUnit()
 * @returns {number | undefined} the converted value, or undefined if the units do not fit
 */
function convertUnit(value, unit, expected) {
    const group = UNIT_GROUPS.find(sizes => expected && Object.hasOwn(sizes, expected));
    if (!unit || !expected || unit === expected) return value;
    return group && Object.hasOwn(group, unit) ? (value * group[unit]) / group[expected] : undefined;
}

/** Sends the mapped ioBroker states to EOS, all of them in one request */
class MeasurementSender {
    /**
     * @param {ioBroker.Adapter} adapter used to read the states and to log
     * @param {(method: string, path: string, body?: object) => Promise<any>} request sends a request to EOS
     * @param {{ source: string, key: string }[]} mappings ioBroker states and their EOS measurement keys
     */
    constructor(adapter, request, mappings) {
        this.adapter = adapter;
        this.request = request;
        this.mappings = mappings;
        /** Current problems by mapping, each one is logged once */
        this.problems = new Map();
        /** Time stamps of the meter readings EOS already has, by key */
        this.sentReadings = new Map();
    }

    async send() {
        const settings = await this.request("GET", "/v1/config/measurement");
        const eosKeys = await this.request("GET", "/v1/measurement/keys");
        if (!Array.isArray(eosKeys)) throw new Error("GET /v1/measurement/keys did not return a list");
        // The time stamp of the EOS records is no measurement, EOS would reject the whole request
        const knownKeys = eosKeys.filter(key => key !== "date_time");

        const values = {};
        const readings = new Map();
        for (const { source, key } of this.mappings) {
            const mapping = `Measurement ${source} -> ${key}`;
            if (!knownKeys.includes(key)) {
                this.report(mapping, `EOS does not know this measurement key, available: ${knownKeys.join(", ") || "none"}`);
                continue;
            }
            // An invalid ID must not block the other mappings
            const state = await this.adapter.getForeignStateAsync(source).catch(() => null);
            const unit = expectedUnit(key, settings);
            const isMeter = unit === "Wh" || unit === "kWh";
            // EOS interpolates short gaps between two readings, a repeated reading would look like zero consumption
            if (isMeter && state && this.sentReadings.get(key) === state.ts && Date.now() - state.ts < REPEAT_READING_MS) continue;

            const { value, problem } = await this.readValue(source, state, unit);
            this.report(mapping, problem);
            if (value === undefined) continue;
            values[key] = [value];
            if (isMeter) readings.set(key, state.ts);
        }
        if (!Object.keys(values).length) return;

        // Unlike /v1/measurement/value, this endpoint does not answer with the whole history of the key
        await this.request("PUT", "/v1/measurement/data", { start_datetime: new Date().toISOString(), ...values });
        for (const [key, ts] of readings) this.sentReadings.set(key, ts);
        this.adapter.log.debug(`Sent EOS measurements ${JSON.stringify(values)}`);
    }

    /**
     * @param {string} source ID of the ioBroker state
     * @param {ioBroker.State | null | undefined} state its current state
     * @param {string | undefined} expected unit EOS expects
     * @returns {Promise<{ value?: number, problem?: string }>} the value for EOS and what is wrong with it
     */
    async readValue(source, state, expected) {
        if (!state || state.val === null || String(state.val).trim() === "") return { problem: "the state has no value" };
        if (state.q) return { problem: `the state is marked as invalid (quality ${state.q})` };
        if (Date.now() - state.ts > RECENT_MS && !(await this.isRunning(state.from))) {
            return { problem: `the value is outdated, ${state.from.replace("system.adapter.", "")} is stopped or not connected` };
        }
        const raw = Number(state.val);
        if (!Number.isFinite(raw)) return { problem: "the value is not a number" };

        const unit = (await this.adapter.getForeignObjectAsync(source))?.common?.unit?.trim();
        const value = convertUnit(raw, unit, expected);
        if (value === undefined) return { problem: `skipped, unit ${unit} cannot be converted to ${expected}` };
        if (expected === "factor" && !(value >= 0 && value <= 1)) {
            return { problem: "the value is not a state of charge, the state needs the unit % or values from 0 to 1" };
        }
        return { value };
    }

    /**
     * Whether an old value is still valid because the instance that wrote it is running and connected.
     *
     * @param {string | undefined} from origin of the state, e.g. system.adapter.modbus.0
     * @returns {Promise<boolean>} true if the value may be repeated
     */
    async isRunning(from) {
        if (!from?.startsWith("system.adapter.")) return true;
        // Scheduled adapters are only alive and connected during their short runs
        const instance = (await this.adapter.getForeignObjectAsync(from))?.common;
        if (instance?.mode === "schedule") return instance.enabled !== false;
        const connection = await this.adapter.getForeignStateAsync(`${from.replace("system.adapter.", "")}.info.connection`);
        if (connection?.val === false) return false;
        const alive = await this.adapter.getForeignStateAsync(`${from}.alive`);
        return alive?.val === true;
    }

    /**
     * Log a problem once and remember it until it is solved.
     *
     * @param {string} mapping the mapping, or "Measurements" if nothing can be sent
     * @param {string} [problem] text of the problem, nothing if there is none
     */
    report(mapping, problem) {
        if (problem === this.problems.get(mapping)) return;
        if (problem) {
            this.problems.set(mapping, problem);
            this.adapter.log.warn(`${mapping}: ${problem}`);
        } else {
            this.problems.delete(mapping);
            this.adapter.log.info(`${mapping}: problem solved`);
        }
    }
}

module.exports = { MeasurementSender, convertUnit, expectedUnit, SEND_INTERVAL_MS };
