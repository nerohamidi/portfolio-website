// The signal playground. Three waves are drawn on one canvas, each in time or in
// frequency; they can be combined by adding, subtracting or convolving, and any
// of them can be sounded as a tone.

(function () {
  var TAU = 2 * Math.PI;
  // The sliders run from 0.1 to 1 Hz, slow enough to watch. A tone is the same
  // number a thousand times faster, so it can be heard.
  var TONE_SCALE = 1000;
  var OPS = ['+', '−', '∗'];      // add, subtract, convolve
  // Every slider value is a whole number of hundredths of a hertz, so lines are
  // matched on that, and every tone a whole multiple of 10 Hz, so a tenth of a
  // second holds a whole number of cycles of each.
  var LINE_KEY = 100;
  var TONE_LOOP_SEC = 0.1;
  var TIME_ROW = 110;                       // canvas pixels for a wave drawn in time
  var FREQ_ROW = 200;                       // and for one drawn in frequency

  var canvas = document.getElementById('scope');
  var ctx = canvas.getContext('2d');
  var combineOn = document.getElementById('combine-on');
  var combineView = document.getElementById('combine-view');
  var combineTone = document.getElementById('combine-tone');
  var opButtons = document.querySelectorAll('#combine .op');

  // One record per wave: its controls, and its oscillator while a tone sounds.
  var waves = Array.prototype.map.call(document.querySelectorAll('.wave'), function (box, i) {
    var w = {
      name: 'W' + (i + 1),
      on: box.querySelector('.on'),
      freq: box.querySelector('.freq'),
      amp: box.querySelector('.amp'),
      type: box.querySelector('.type'),
      view: box.querySelector('.view'),
      tone: box.querySelector('.tone'),
      outputs: box.querySelectorAll('output'),
      osc: null,
      gain: null
    };
    w.freq.addEventListener('input', function () { showValues(w); retune(w); rebuildCombinedTone(); });
    w.amp.addEventListener('input', function () { showValues(w); retune(w); rebuildCombinedTone(); });
    w.type.addEventListener('change', function () { retune(w); rebuildCombinedTone(); });
    w.on.addEventListener('change', rebuildCombinedTone);
    w.view.addEventListener('click', function () { toggle(w.view); });
    w.tone.addEventListener('click', function () { toggleTone(w); });
    showValues(w);
    return w;
  });

  var ops = ['+', '+'];       // between W1 and W2, and between W2 and W3
  var audio = null;           // the AudioContext, made on the first tone
  var combinedSource = null;  // the combined tone, while it sounds
  var startTime = performance.now();

  function pressed(button) { return button.getAttribute('aria-pressed') === 'true'; }

  function toggle(button) {
    var on = !pressed(button);
    button.setAttribute('aria-pressed', on ? 'true' : 'false');
    button.textContent = button.textContent.replace(on ? 'frequency' : 'time', on ? 'time' : 'frequency');
    return on;
  }

  function showValues(w) {
    w.outputs[0].value = Number(w.freq.value).toFixed(2) + ' Hz';
    w.outputs[1].value = Number(w.amp.value).toFixed(2);
  }

  function isOn(w) { return w.on.checked; }
  function freqOf(w) { return Number(w.freq.value); }
  function ampOf(w) { return Number(w.amp.value); }

  // --- the maths ---------------------------------------------------------------

  // One sample of a unit wave at a given angle. Every shape but the cosine
  // starts at zero and rises, as a sine does, which is also how Web Audio's
  // oscillators draw them; harmonics() below is the series of exactly these.
  function shape(type, angle) {
    var p = ((angle % TAU) + TAU) % TAU;
    switch (type) {
      case 'cos': return Math.cos(angle);
      case 'square': return p < Math.PI ? 1 : -1;
      case 'sawtooth': return p < Math.PI ? p / Math.PI : p / Math.PI - 2;
      case 'triangle':
        if (p < Math.PI / 2) return 2 * p / Math.PI;
        if (p < 3 * Math.PI / 2) return 2 - 2 * p / Math.PI;
        return 2 * p / Math.PI - 4;
      default: return Math.sin(angle);
    }
  }

  // The Fourier series of each shape, as cosines: the wave is the sum of
  // mag·cos(n·angle + phase). Only harmonics up to the `count`th are returned.
  function harmonics(type, amp, count) {
    var out = [];
    var n, sign;
    switch (type) {
      case 'cos':
        out.push({ n: 1, mag: amp, phase: 0 });
        break;
      case 'square':
        for (n = 1; n <= count; n += 2) out.push({ n: n, mag: amp * 4 / (n * Math.PI), phase: -Math.PI / 2 });
        break;
      case 'sawtooth':
        for (n = 1; n <= count; n++) {
          sign = n % 2 ? 1 : -1;
          out.push({ n: n, mag: amp * 2 / (n * Math.PI), phase: sign * -Math.PI / 2 });
        }
        break;
      case 'triangle':
        for (n = 1; n <= count; n += 2) {
          sign = ((n - 1) / 2) % 2 ? -1 : 1;
          out.push({ n: n, mag: amp * 8 / (n * n * Math.PI * Math.PI), phase: sign * -Math.PI / 2 });
        }
        break;
      default:
        out.push({ n: 1, mag: amp, phase: -Math.PI / 2 });
    }
    return out;
  }

  function wrapPhase(phase) {
    // A modulo, not a loop: a moving wave's phase grows without bound.
    var p = ((phase + Math.PI) % TAU + TAU) % TAU - Math.PI;
    return p === -Math.PI ? Math.PI : p;
  }

  function phaseLabel(phase) {
    var p = wrapPhase(phase);
    var quarters = Math.round(p / (Math.PI / 4));
    if (Math.abs(p - quarters * Math.PI / 4) > 0.01) return (p / Math.PI).toFixed(2) + 'π';
    var names = { 0: '0', 1: 'π/4', 2: 'π/2', 3: '3π/4', 4: 'π' };
    return (quarters < 0 ? '−' : '') + names[Math.abs(quarters)];
  }

  // A wave's spectrum as a list of lines { hz, mag, phase }, one per harmonic
  // below maxHz: the wave is the sum of mag·cos(2π·hz·τ + phase). `delay`
  // shifts the wave later in time, which turns each line's phase by −2π·hz·delay.
  function spectrumOf(w, maxHz, delay) {
    var f = freqOf(w);
    return harmonics(w.type.value, ampOf(w), Math.floor(maxHz / f + 1e-9)).map(function (h) {
      var hz = f * h.n;
      return { hz: hz, mag: h.mag, phase: wrapPhase(h.phase - TAU * hz * (delay || 0)) };
    });
  }

  function lineKey(hz) { return Math.round(hz * LINE_KEY); }

  // a + sign·b: lines at the same frequency add as phasors, so a wave minus
  // itself leaves nothing.
  function addSpectra(a, b, sign) {
    var byKey = {};
    function put(line, s) {
      var k = lineKey(line.hz);
      var acc = byKey[k] || (byKey[k] = { hz: line.hz, re: 0, im: 0 });
      acc.re += s * line.mag * Math.cos(line.phase);
      acc.im += s * line.mag * Math.sin(line.phase);
    }
    a.forEach(function (line) { put(line, 1); });
    b.forEach(function (line) { put(line, sign); });
    return Object.keys(byKey).map(function (k) { return byKey[k]; })
      .filter(function (acc) { return Math.hypot(acc.re, acc.im) > 1e-9; })
      .map(function (acc) { return { hz: acc.hz, mag: Math.hypot(acc.re, acc.im), phase: Math.atan2(acc.im, acc.re) }; })
      .sort(function (x, y) { return x.hz - y.hz; });
  }

  // Periodic convolution, averaged over a common period T:
  //   (a ∗ b)(t) = (1/T) ∫ a(τ) b(t − τ) dτ.
  // It multiplies the Fourier coefficients, so only frequencies both waves hold
  // survive. Two cosines A·cos(ωt + φ) and B·cos(ωt + θ) give (AB/2)·cos(ωt + φ + θ);
  // two waves with no frequency in common convolve to zero.
  function convolveSpectra(a, b) {
    var byKey = {};
    b.forEach(function (line) { byKey[lineKey(line.hz)] = line; });
    var out = [];
    a.forEach(function (line) {
      var other = byKey[lineKey(line.hz)];
      if (other) out.push({ hz: line.hz, mag: line.mag * other.mag / 2, phase: wrapPhase(line.phase + other.phase) });
    });
    return out;
  }

  // The samples of a sum of lines at times τ0, τ0 + dτ, ...
  function synthesize(lines, count, dt) {
    var out = new Float32Array(count);
    lines.forEach(function (line) {
      var step = TAU * line.hz * dt;
      for (var i = 0; i < count; i++) out[i] += line.mag * Math.cos(step * i + line.phase);
    });
    return out;
  }

  // Runs W1 op W2 op W3, skipping waves that are off, and returns the result's
  // spectrum and, if `samplesOf` is given, its samples. Sums are made from each
  // wave's exact samples; once a convolution is involved the samples are rebuilt
  // from the product spectrum, whose lines fall off fast enough not to ring.
  function combine(maxHz, delay, samplesOf, synth) {
    var acc = null;
    waves.forEach(function (w, i) {
      if (!isOn(w)) return;
      var spec = spectrumOf(w, maxHz, delay);
      var samples = samplesOf ? samplesOf(w) : null;
      if (!acc) { acc = { spec: spec, samples: samples }; return; }
      var op = ops[i - 1];
      if (op === '∗') {
        acc.spec = convolveSpectra(acc.spec, spec);
        if (samplesOf) acc.samples = synth(acc.spec);
        return;
      }
      var sign = op === '+' ? 1 : -1;
      acc.spec = addSpectra(acc.spec, spec, sign);
      if (samplesOf) for (var k = 0; k < samples.length; k++) acc.samples[k] += sign * samples[k];
    });
    return acc;
  }

  // --- drawing -------------------------------------------------------------------

  var colours = { fg: '#111', muted: '#666', line: '#ccc' };

  function readColours() {
    var style = getComputedStyle(document.documentElement);
    colours.fg = style.getPropertyValue('--fg').trim() || colours.fg;
    colours.muted = style.getPropertyValue('--muted').trim() || colours.muted;
    colours.line = style.getPropertyValue('--line').trim() || colours.line;
  }
  readColours();
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', readColours);

  function text(str, x, y, align, colour) {
    ctx.fillStyle = colour || colours.muted;
    ctx.font = '11px ui-monospace, monospace';
    ctx.textAlign = align || 'left';
    ctx.fillText(str, x, y);
  }

  // The screen spans ten seconds: 0.1 Hz fits one cycle on it, 1 Hz ten.
  var SCREEN_SEC = 10;

  // The samples of one wave across the screen, delayed by t so it moves.
  function timeSamples(w, width, t) {
    var f = freqOf(w);
    var amp = ampOf(w);
    var out = new Float32Array(width + 1);
    for (var x = 0; x <= width; x++) {
      out[x] = amp * shape(w.type.value, TAU * f * (SCREEN_SEC * x / width - t));
    }
    return out;
  }

  function drawTime(samples, top, rowHeight, width, lineWidth) {
    var mid = top + rowHeight / 2;
    var scale = rowHeight * 0.2;
    ctx.strokeStyle = colours.line;
    ctx.lineWidth = 1;
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(0, mid);
    ctx.lineTo(width, mid);
    ctx.stroke();

    ctx.strokeStyle = colours.fg;
    ctx.lineWidth = lineWidth || 1.5;
    ctx.beginPath();
    for (var x = 0; x <= width; x++) {
      var y = mid - scale * samples[x];
      if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  // A frequency axis from -1 to 1 Hz, drawn at y, with its ticks.
  function drawAxis(y, width, label) {
    var margin = 30;
    var pxPerHz = (width - 2 * margin) / 2;
    var centre = width / 2;
    ctx.strokeStyle = colours.line;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(margin, y);
    ctx.lineTo(width - margin, y);
    for (var f = -1; f <= 1.001; f += 0.25) {
      var x = centre + f * pxPerHz;
      ctx.moveTo(x, y - 3);
      ctx.lineTo(x, y + 3);
    }
    ctx.stroke();
    text('-1', centre - pxPerHz, y + 14, 'center');
    text('0', centre, y + 14, 'center');
    text('1 Hz', centre + pxPerHz, y + 14, 'center');
    text(label, width - margin, y - 6, 'right');
    return { centre: centre, pxPerHz: pxPerHz, margin: margin };
  }

  // Magnitude spikes above one axis and phase stems on another, for a list of
  // { hz, mag, phase } lines. The spectrum is two-sided: a real cosine of
  // amplitude A is a pair of lines of height A/2 at ±f, with opposite phases.
  function drawSpectrum(items, top, rowHeight, width) {
    var magAxis = top + rowHeight * 0.5;
    var phaseAxis = top + rowHeight * 0.85;
    var spikeScale = Math.min(80, rowHeight * 0.4);
    var stemScale = rowHeight * 0.1;
    var axis = drawAxis(magAxis, width, '|X(f)|');
    drawAxis(phaseAxis, width, '∠X(f)');
    text('±π', axis.margin - 4, phaseAxis - stemScale + 4, 'right');

    items.forEach(function (h, k) {
      var hz = h.hz;
      var right = axis.centre + hz * axis.pxPerHz;
      var left = axis.centre - hz * axis.pxPerHz;
      if (right > width - axis.margin + 0.5) return;
      var mag = h.mag / 2;
      var height = Math.min(spikeScale * mag, rowHeight * 0.45);
      var phase = h.phase;

      ctx.strokeStyle = colours.fg;
      ctx.lineWidth = k === 0 ? 2 : 1.2;
      [right, left].forEach(function (x, side) {
        ctx.beginPath();
        ctx.moveTo(x, magAxis);
        ctx.lineTo(x, magAxis - height);
        ctx.stroke();
        // A real signal's spectrum is symmetric in magnitude and odd in phase.
        var ph = side ? -phase : phase;
        var stem = phaseAxis - (ph / Math.PI) * stemScale;
        ctx.beginPath();
        ctx.moveTo(x, phaseAxis);
        ctx.lineTo(x, stem);
        ctx.stroke();
        ctx.fillStyle = colours.fg;
        ctx.beginPath();
        ctx.arc(x, stem, 2.5, 0, TAU);
        ctx.fill();
        if (k < 3) {
          text(mag.toFixed(2), x, magAxis - height - 5, 'center', colours.fg);
          text((side ? '-' : '') + hz.toFixed(2), x, magAxis + 14, 'center', colours.fg);
          text(phaseLabel(ph), x, ph >= 0 ? stem - 6 : stem + 14, 'center', colours.fg);
        }
      });
    });
  }

  function draw() {
    var t = (performance.now() - startTime) / 1000;
    var showCombined = combineOn.checked;
    var rows = waves.map(function (w) { return pressed(w.view) ? FREQ_ROW : TIME_ROW; });
    if (showCombined) rows.push(pressed(combineView) ? FREQ_ROW : TIME_ROW);
    var height = rows.reduce(function (a, b) { return a + b; }, 0);

    var width = canvas.clientWidth;
    var dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.height = height + 'px';
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    var top = 0;
    waves.forEach(function (w, i) {
      var rowHeight = rows[i];
      if (i) {
        ctx.strokeStyle = colours.line;
        ctx.beginPath();
        ctx.moveTo(0, top);
        ctx.lineTo(width, top);
        ctx.stroke();
      }
      text(w.name + (isOn(w) ? '' : ' (off)'), 8, top + 14, 'left', colours.fg);
      if (isOn(w)) {
        if (pressed(w.view)) {
          drawSpectrum(spectrumOf(w, 1, 0), top, rowHeight, width);
        } else {
          drawTime(timeSamples(w, width, t), top, rowHeight, width);
        }
      }
      top += rowHeight;
    });

    if (!showCombined) return;
    var rowHeight = rows[3];
    ctx.strokeStyle = colours.line;
    ctx.beginPath();
    ctx.moveTo(0, top);
    ctx.lineTo(width, top);
    ctx.stroke();
    var names = waves.map(function (w, i) { return (i ? ' ' + ops[i - 1] + ' ' : '') + w.name; }).join('');
    text(names, 8, top + 14, 'left', colours.fg);

    if (pressed(combineView)) {
      // The spectrum of the result itself: sums add lines as phasors, and a
      // convolution multiplies them.
      var combined = combine(1, 0);
      if (combined) drawSpectrum(combined.spec, top, rowHeight, width);
    } else {
      // Lines up to the finest detail the screen can show, two pixels a cycle.
      var dt = SCREEN_SEC / width;
      var result = combine(width / (2 * SCREEN_SEC), t,
        function (w) { return timeSamples(w, width, t); },
        function (spec) { return synthesize(spec, width + 1, dt); });
      if (result) drawTime(result.samples, top, rowHeight, width, 2.5);
    }
  }

  function loop() {
    draw();
    requestAnimationFrame(loop);
  }

  // --- tones -------------------------------------------------------------------

  function ensureAudio() {
    if (!audio) audio = new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state === 'suspended') audio.resume();
    return audio;
  }

  function oscType(type) { return type === 'sin' || type === 'cos' ? 'sine' : type; }

  function toggleTone(w) {
    if (w.osc) {
      w.osc.stop();
      w.osc.disconnect();
      w.gain.disconnect();
      w.osc = null;
      w.gain = null;
      w.tone.setAttribute('aria-pressed', 'false');
      return;
    }
    ensureAudio();
    w.osc = audio.createOscillator();
    w.gain = audio.createGain();
    w.osc.connect(w.gain);
    w.gain.connect(audio.destination);
    retune(w);
    w.osc.start();
    w.tone.setAttribute('aria-pressed', 'true');
  }

  // Keeps a sounding tone in step with its sliders.
  function retune(w) {
    if (!w.osc) return;
    w.osc.type = oscType(w.type.value);
    w.osc.frequency.value = freqOf(w) * TONE_SCALE;
    w.gain.gain.value = ampOf(w) * 0.15;
  }

  // The combined wave at the audio rate, built from its spectrum so it is
  // combined exactly as the picture is. Only lines below Nyquist are summed, so
  // nothing aliases (an oscillator is band-limited the same way), and the loop
  // holds a whole number of cycles of every line, so it joins without a click.
  function combinedBuffer() {
    var rate = audio.sampleRate;
    // Spectra are worked in slider hertz; the tone is the same lines, faster.
    var combined = combine(rate / 2 / TONE_SCALE * 0.999, 0);
    if (!combined) return null;
    var count = Math.round(rate * TONE_LOOP_SEC);
    var samples = synthesize(combined.spec, count, TONE_SCALE / rate);
    var buffer = audio.createBuffer(1, count, rate);
    buffer.copyToChannel(samples, 0);
    return buffer;
  }

  function stopCombinedTone() {
    if (!combinedSource) return;
    combinedSource.stop();
    combinedSource.disconnect();
    combinedSource = null;
    combineTone.setAttribute('aria-pressed', 'false');
  }

  function startCombinedTone() {
    ensureAudio();
    var buffer = combinedBuffer();
    if (!buffer) return;
    var peak = 0;
    buffer.getChannelData(0).forEach(function (v) { peak = Math.max(peak, Math.abs(v)); });
    var gain = audio.createGain();
    gain.gain.value = peak > 0 ? Math.min(0.15, 0.95 / peak) : 0;
    combinedSource = audio.createBufferSource();
    combinedSource.buffer = buffer;
    combinedSource.loop = true;
    combinedSource.connect(gain);
    gain.connect(audio.destination);
    combinedSource.start();
    combineTone.setAttribute('aria-pressed', 'true');
  }

  function rebuildCombinedTone() {
    if (!combinedSource) return;
    stopCombinedTone();
    startCombinedTone();
  }

  // --- wiring ------------------------------------------------------------------

  Array.prototype.forEach.call(opButtons, function (button, i) {
    button.addEventListener('click', function () {
      ops[i] = OPS[(OPS.indexOf(ops[i]) + 1) % OPS.length];
      button.textContent = ops[i];
      rebuildCombinedTone();
    });
  });

  combineOn.addEventListener('change', function () {
    if (!combineOn.checked) stopCombinedTone();
  });
  combineView.addEventListener('click', function () { toggle(combineView); });
  combineTone.addEventListener('click', function () {
    if (combinedSource) stopCombinedTone();
    else if (combineOn.checked) startCombinedTone();
  });

  loop();
})();
