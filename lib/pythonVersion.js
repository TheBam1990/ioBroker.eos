"use strict";

/**
 * Minimum Python version of an EOS release.
 *
 * @param {string} pyproject content of the pyproject.toml of EOS
 * @returns {string | undefined} for example 3.13.5, or undefined if EOS does not name one
 */
function requiredPython(pyproject) {
    return /^requires-python\s*=\s*["'][^"']*>=\s*(\d+(?:\.\d+)*)/m.exec(pyproject)?.[1];
}

/**
 * Compare two version numbers.
 *
 * @param {string} version for example 3.11.2
 * @param {string} minimum for example 3.13.5
 * @returns {boolean} true if version is older than minimum
 */
function isOlder(version, minimum) {
    const [have, need] = [version, minimum].map(text => text.split(".").map(part => parseInt(part, 10) || 0));
    const index = need.findIndex((part, i) => part !== (have[i] ?? 0));
    return index >= 0 && (have[index] ?? 0) < need[index];
}

module.exports = { isOlder, requiredPython };
