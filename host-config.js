'use strict';
// host.config parsing, shared by launcher-server.js and its tests.
// host.config is KEY=VALUE lines (';' comments) that launch_pixelstream.bat and start_wilbur.bat also read.
// The launcher needs HOST_NAME (shown in /api/status) and the image name of the streamed UE5 build, so Stop,
// the pre-launch cleanup and the crash watch follow whatever UE5_EXE points at instead of one hard-coded build.
const DEFAULTS = { HOST_NAME: "Erick's GPU Rig", UE5_IMAGE: 'ArchVizProject3.exe' };

function parseHostConfig(text) {
  const out = { HOST_NAME: DEFAULTS.HOST_NAME, UE5_EXE: null, UE5_IMAGE: DEFAULTS.UE5_IMAGE };
  String(text || '').split(/\r?\n/).forEach((raw) => {
    const line = raw.trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) return;
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (!m) return;
    const key = m[1], value = m[2].trim();
    if (key === 'HOST_NAME' && value) out.HOST_NAME = value;
    if (key === 'UE5_EXE' && value) {
      out.UE5_EXE = value;
      const image = value.split(/[\\/]/).pop();
      // taskkill /IM and tasklist /FI "IMAGENAME eq" only take a plain file name
      if (/^[A-Za-z0-9_.\- ]+\.exe$/i.test(image)) out.UE5_IMAGE = image;
    }
  });
  return out;
}

module.exports = { parseHostConfig, DEFAULTS };
