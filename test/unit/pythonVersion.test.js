"use strict";

const assert = require("node:assert/strict");
const { isOlder, requiredPython } = require("../../lib/pythonVersion");

describe("Python version", () => {
    it("reads the minimum version from pyproject.toml", () => {
        assert.equal(requiredPython('[project]\nname = "akkudoktor-eos"\nrequires-python = ">=3.13.5"\n'), "3.13.5");
        assert.equal(requiredPython('requires-python = ">=3.11, <4"'), "3.11");
        assert.equal(requiredPython("[project]"), undefined);
    });

    it("compares versions by number", () => {
        assert.equal(isOlder("3.11.2", "3.13.5"), true);
        assert.equal(isOlder("3.13.3", "3.13.5"), true);
        assert.equal(isOlder("3.9.18", "3.11"), true);
        assert.equal(isOlder("3.13.5", "3.13.5"), false);
        assert.equal(isOlder("3.14.0rc1", "3.13.5"), false);
        assert.equal(isOlder("3.13.5", "3.13"), false);
    });
});
