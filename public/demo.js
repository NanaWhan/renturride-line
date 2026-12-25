(function () {
  'use strict';

  var $ = function (id) {
    return document.getElementById(id);
  };

  var POLL_MS = 1000;
  var RENTER_HINT = {
    ringing: "The owner's phone is ringing. Answer it to say if the car is free.",
    held: "You are on hold while you use the owner's phone.",
  };

  var reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var pair = null;
  var pairing = null;
  var statusPoll = null;
  var sample = null;

  function text(tag, className, content) {
    var el = document.createElement(tag);
    if (className) el.className = className;
    el.textContent = content;
    return el;
  }

  function two(n) {
    return (n < 10 ? '0' : '') + n;
  }

  function showPhone(name) {
    document.body.dataset.phone = name;
    $('tab-renter').setAttribute('aria-pressed', String(name === 'renter'));
    $('tab-owner').setAttribute('aria-pressed', String(name === 'owner'));
  }

  function showVoice(level) {
    if (!reducedMotion) $('link-desk').style.setProperty('--voice', (1 + Math.min(0.32, level * 0.8)).toFixed(2));
  }

  function levelMeter(root) {
    var bars = Array.prototype.slice.call(root.children);
    var shape = [0.5, 0.8, 1, 0.75, 0.45];
    return function (level) {
      if (reducedMotion) return;
      showVoice(level);
      bars.forEach(function (bar, i) {
        bar.style.transform = 'scaleY(' + Math.max(0.12, Math.min(1, level * 2.2 * shape[i])).toFixed(2) + ')';
      });
    };
  }

  var renterUi = {
    phone: $('renter-phone'),
    state: 'idle',
    startedAt: 0,
    messagesOpen: false,
    level: levelMeter($('renter-levels')),
  };
  var ownerUi = { phone: $('owner-phone'), state: 'idle', startedAt: 0, level: levelMeter($('owner-levels')) };

  var car = { el: $('link-car'), at: null, answer: null };
  var CAR_STOP = {
    home: { distance: '15%', rotate: 'auto 180deg' },
    desk: { distance: '32%', rotate: 'auto 0deg' },
    deskBack: { distance: '68%', rotate: 'auto 180deg' },
    owner: { distance: '85%', rotate: 'auto 0deg' },
  };

  function driveTo(stop) {
    if (car.at === stop) return;
    car.at = stop;
    var from = getComputedStyle(car.el);
    var start = { offsetDistance: from.offsetDistance, offsetRotate: from.offsetRotate };
    var target = CAR_STOP[stop === 'cruise' ? 'home' : stop];
    if (car.trip) car.trip.cancel();
    car.trip = null;
    car.el.classList.remove('cruising');
    car.el.style.offsetDistance = target.distance;
    car.el.style.offsetRotate = target.rotate;
    if (reducedMotion || !car.el.animate) return;
    var trip = car.el.animate([start, { offsetDistance: target.distance, offsetRotate: target.rotate }], {
      duration: 1700,
      easing: 'ease-in-out',
    });
    car.trip = trip;
    trip.onfinish = function () {
      if (car.at === 'cruise') car.el.classList.add('cruising');
    };
  }

  function renderCar(inCall) {
    if (car.answer !== 'yes' && ownerUi.state !== 'idle') {
      car.visited = true;
      driveTo('owner');
    } else if (!inCall) {
      if (car.at) driveTo('cruise');
    } else if (car.answer === 'yes') {
      driveTo('home');
    } else {
      driveTo(car.visited ? 'deskBack' : 'desk');
    }
  }

  function newTrip() {
    car.answer = null;
    car.visited = false;
  }

  var SCREEN = { idle: 'home', ringing: 'ring', calling: 'call', connected: 'call', held: 'call' };

  function duration(since) {
    var s = Math.max(0, Math.floor((Date.now() - since) / 1000));
    return two(Math.floor(s / 60)) + ':' + two(s % 60);
  }

  function setText(el, value) {
    if (el.textContent !== value) el.textContent = value;
  }

  function renderClock() {
    var now = new Date();
    var time = two(now.getHours()) + ':' + two(now.getMinutes());
    document.querySelectorAll('.clock').forEach(function (el) {
      setText(el, time);
    });
    setText($('lock-date'), now.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' }));
    if (renterUi.state === 'connected') setText($('renter-status'), duration(renterUi.startedAt));
    if (renterUi.startedAt && renterUi.messagesOpen) setText($('back-to-call'), 'Back to call ' + duration(renterUi.startedAt));
    if (ownerUi.state === 'connected') setText($('owner-timer'), duration(ownerUi.startedAt));
  }

  function renderRenter() {
    var inCall = SCREEN[renterUi.state] === 'call';
    var ringing = renterUi.state === 'ringing';
    var ownerRinging = inCall && ownerUi.state === 'ringing';
    renterUi.phone.dataset.state = renterUi.state;
    renterUi.phone.dataset.screen = renterUi.messagesOpen && !ringing ? 'messages' : SCREEN[renterUi.state];
    $('renter-incoming').hidden = !ringing;
    $('back-to-call').hidden = !inCall;
    var hint = renterUi.state === 'held' ? RENTER_HINT.held : ownerRinging ? RENTER_HINT.ringing : '';
    if ($('renter-hint').textContent !== hint) {
      $('renter-hint').textContent = hint;
      $('renter-hint').hidden = hint === '';
      $('captions').scrollTop = $('captions').scrollHeight;
    }
    if (!inCall || renterUi.state === 'held') renterUi.level(0);
    renderCar(inCall);
    renderClock();
  }

  function setRenter(state, message, isError) {
    renterUi.state = state;
    if (state === 'idle') {
      renterUi.startedAt = 0;
      $('renter-idle').textContent = message;
      $('renter-idle').classList.toggle('error', Boolean(isError));
    } else {
      if (state === 'connected' && !renterUi.startedAt) renterUi.startedAt = Date.now();
      $('renter-status').textContent = message;
    }
    renderRenter();
  }

  var ownerText = null;
  var DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var OWNER_TEXT_ENDING = {
    yes: 'You said yes. The assistant is telling the renter.',
    no: 'You said no. The car will not be booked for these dates.',
    closed: 'This request is no longer open.',
  };

  function shortDate(value) {
    var date = new Date(value);
    return (
      [DAYS[date.getUTCDay()], date.getUTCDate(), MONTHS[date.getUTCMonth()]].join(' ') +
      ' ' +
      two(date.getUTCHours()) +
      ':' +
      two(date.getUTCMinutes())
    );
  }

  function ownerTextWaits() {
    return Boolean(ownerText) && ownerText.status === 'open';
  }

  function callEndedText() {
    return ownerTextWaits()
      ? "Call ended. Answer the text on the owner's phone to finish this booking."
      : 'Call ended. The assistant can call you back here.';
  }

  function renderOwnerTab() {
    var ringing = ownerUi.state === 'ringing';
    $('tab-owner').classList.toggle('is-ringing', ringing || ownerTextWaits());
    setText($('tab-owner'), ringing ? 'Owner: ringing' : ownerTextWaits() ? 'Owner: new text' : "Owner's phone");
  }

  function renderOwnerText(note) {
    var open = ownerTextWaits();
    $('owner-text').hidden = !ownerText;
    if (ownerText) {
      setText(
        $('owner-text-body'),
        open
          ? 'Is your ' +
              ownerText.car +
              ' free, ' +
              shortDate(ownerText.start) +
              ' to ' +
              shortDate(ownerText.end) +
              ', pickup ' +
              ownerText.area +
              '?'
          : OWNER_TEXT_ENDING[ownerText.status] || OWNER_TEXT_ENDING.closed,
      );
      setText($('owner-text-note'), note || '');
      $('owner-text-actions').hidden = !open;
      $('owner-text-yes').disabled = Boolean(ownerText.sending);
      $('owner-text-no').disabled = Boolean(ownerText.sending);
    }
    renderOwnerTab();
  }

  function takeOwnerText(next) {
    if (!next || typeof next.bookingId !== 'string') return;
    var isNew = !ownerText || ownerText.bookingId !== next.bookingId;
    if (!isNew && (ownerText.status !== 'open' || next.status === 'open')) return;
    ownerText = next;
    renderOwnerText();
    showCallEnded();
    if (isNew && ownerTextWaits() && renterUi.state === 'idle') showPhone('owner');
  }

  function showCallEnded() {
    if (renterUi.state === 'idle' && renter.registered) $('renter-idle').textContent = callEndedText();
  }

  function answerOwnerText(answer) {
    var asked = ownerText;
    if (!ownerTextWaits() || asked.sending) return;
    asked.sending = true;
    renderOwnerText();
    function finish(status) {
      if (ownerText !== asked) return;
      asked.sending = false;
      if (status) asked.status = status;
      renderOwnerText(status ? '' : 'Your answer did not save. Try again.');
      if (!status) return;
      showCallEnded();
      showPhone('renter');
    }
    fetch('/demo/owner-answer', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pair: pair, bookingId: asked.bookingId, answer: answer }),
    })
      .then(function (res) {
        if (!res.ok && res.status !== 410) return finish(null);
        return res.json().then(function (body) {
          finish(body.status || 'closed');
        });
      })
      .catch(function () {
        finish(null);
      });
  }

  function setOwner(state, message, isError) {
    ownerUi.state = state;
    if (state === 'idle') {
      $('owner-idle').textContent = message;
      $('owner-idle').classList.toggle('error', Boolean(isError));
      ownerUi.level(0);
    } else if (state === 'connected') {
      ownerUi.startedAt = Date.now();
      $('owner-status').textContent = message;
    }
    ownerUi.phone.dataset.state = state;
    ownerUi.phone.dataset.screen = SCREEN[state];
    $('owner-incoming').hidden = state !== 'ringing';
    renderOwnerTab();
    renderRenter();
  }

  function setKeys(enabled) {
    ['1', '2'].forEach(function (digit) {
      var key = $('owner-key-' + digit);
      key.disabled = !enabled;
      if (enabled) key.classList.remove('pressed');
    });
  }

  function clearCaptions(message) {
    var box = $('captions');
    box.textContent = '';
    if (message) box.appendChild(text('p', 'cap wait', message));
  }

  function addCaption(who, content) {
    var box = $('captions');
    var waiting = box.querySelector('.wait');
    if (waiting) waiting.remove();
    var line = text('p', who === 'caller' ? 'cap me' : 'cap', '');
    if (who !== 'caller') line.appendChild(text('b', '', 'Assistant'));
    line.appendChild(document.createTextNode(content));
    box.appendChild(line);
    box.scrollTop = box.scrollHeight;
  }

  function openMessages(open) {
    renterUi.messagesOpen = open;
    if (open) {
      $('sms-notice').hidden = true;
      $('msg-badge').hidden = true;
      $('msg-badge').textContent = '';
    }
    renderRenter();
    if (open) $('thread').scrollTop = $('thread').scrollHeight;
    $(open ? 'close-messages' : SCREEN[renterUi.state] === 'call' ? 'renter-hangup' : 'open-messages').focus({ preventScroll: true });
  }

  function addMessage(link, isSample) {
    $('thread-empty').hidden = true;
    $('thread-note').hidden = false;
    var now = new Date();
    var time = text('p', 'sms-time', 'Today ' + two(now.getHours()) + ':' + two(now.getMinutes()));
    if (isSample) time.dataset.sample = 'true';
    $('thread').appendChild(time);
    var sms = document.createElement('div');
    sms.className = 'sms';
    if (isSample) sms.dataset.sample = 'true';
    sms.appendChild(text('p', '', 'Complete your booking payment for the ' + link.car + ' here:'));
    var pay = document.createElement(isSample ? 'div' : 'a');
    pay.className = 'pay-link';
    pay.textContent = isSample ? 'Payment link goes here' : 'Pay with Paystack';
    pay.appendChild(
      text('span', '', isSample ? 'Sample message, no real link' : link.reference ? 'Test mode, ref ' + link.reference : 'Test mode'),
    );
    if (!isSample) {
      feed.buttons.set(link.bookingId, pay);
      feed.latestId = link.bookingId;
      pay.href = link.paymentLink;
      pay.target = '_blank';
      pay.rel = 'noopener noreferrer';
    }
    sms.appendChild(pay);
    $('thread').appendChild(sms);
    if (renterUi.messagesOpen) {
      $('thread').scrollTop = $('thread').scrollHeight;
      return;
    }
    $('sms-notice-text').textContent = 'Complete your booking payment for the ' + link.car;
    $('sms-notice').hidden = false;
    $('msg-badge').textContent = String(Number($('msg-badge').textContent || 0) + 1);
    $('msg-badge').hidden = false;
  }

  function seconds(ms) {
    return (ms / 1000).toFixed(1) + ' s';
  }

  function resetSteps() {
    document.querySelectorAll('#steps li').forEach(function (li) {
      li.classList.remove('is-done');
      li.querySelectorAll('.detail, .ms').forEach(function (el) {
        el.remove();
      });
    });
    $('reply-time').textContent = 'Each step fills in during a call';
  }

  function markStep(step, detail, ms) {
    var li = document.querySelector('#steps li[data-step="' + step + '"]');
    if (!li) return;
    li.classList.add('is-done');
    li.querySelectorAll('.detail, .ms').forEach(function (el) {
      el.remove();
    });
    if (typeof ms === 'number') li.appendChild(text('span', 'ms', seconds(ms)));
    li.appendChild(text('span', 'detail', detail));
  }

  var feed = { seen: {}, buttons: new Map(), lastLink: null, asked: 0, answered: 0 };

  function isPaystackLink(address) {
    try {
      var url = new URL(address);
      return url.protocol === 'https:' && /(^|\.)paystack\.com$/.test(url.hostname);
    } catch {
      return false;
    }
  }

  function eventKey(ev) {
    return [ev.at, ev.step, ev.detail].join('|');
  }

  function showEvent(ev) {
    if (ev.step === 'caller' || ev.step === 'assistant') {
      addCaption(ev.step, ev.detail);
    } else if (ev.step === 'llm') {
      if (typeof ev.ms === 'number') $('reply-time').textContent = 'Last reply took ' + seconds(ev.ms) + ' to start';
    } else {
      markStep(ev.step, ev.detail, ev.ms);
    }
  }

  function withdraw(id) {
    var button = feed.buttons.get(id);
    if (!button) return;
    button.removeAttribute('href');
    button.textContent = 'This booking was cancelled.';
    feed.buttons.delete(id);
    if (id === feed.latestId) {
      feed.lastLink = null;
      $('sms-notice-text').textContent = button.textContent;
    }
  }

  function pollStatusOnce() {
    if (!pair || sample) return;
    var turn = ++feed.asked;
    fetch('/demo/status?pair=' + encodeURIComponent(pair), { cache: 'no-store' })
      .then(function (res) {
        return res.ok ? res.json() : null;
      })
      .then(function (body) {
        if (!body || sample) return;
        (body.events || []).forEach(function (ev) {
          var key = eventKey(ev);
          if (feed.seen[key]) return;
          feed.seen[key] = true;
          showEvent(ev);
        });
        if (turn < feed.answered) return;
        feed.answered = turn;
        takeOwnerText(body.ownerText);
        var link = body.paymentLink;
        (body.cancelledBookings || []).forEach(withdraw);
        if (link === null && feed.lastLink) withdraw(feed.latestId);
        if (link && isPaystackLink(link.paymentLink) && link.paymentLink !== feed.lastLink) {
          feed.lastLink = link.paymentLink;
          addMessage(link, false);
        }
      })
      .catch(function () {
        return null;
      });
  }

  function stopStatusPoll() {
    if (statusPoll) clearInterval(statusPoll);
    statusPoll = null;
  }

  function startStatusPoll() {
    if (!pair) return;
    stopStatusPoll();
    pollStatusOnce();
    statusPoll = setInterval(pollStatusOnce, POLL_MS);
  }

  function fetchToken(role, placing) {
    if (pair) return requestToken(role, placing);
    if (pairing) {
      return pairing.then(
        function () {
          return fetchToken(role, placing);
        },
        function () {
          return fetchToken(role, placing);
        },
      );
    }
    var first = requestToken(role, placing);
    function done() {
      if (pairing === first) pairing = null;
    }
    pairing = first;
    first.then(done, done);
    return first;
  }

  var CODE_NEEDED = 'Enter the judge code, or watch the sample call.';
  var CODE_KEY = 'call-code';
  var codeNeeded = false;

  function savedCode(value) {
    try {
      if (value === undefined) return window.sessionStorage.getItem(CODE_KEY) || '';
      if (value) window.sessionStorage.setItem(CODE_KEY, value);
      else window.sessionStorage.removeItem(CODE_KEY);
    } catch {
      return '';
    }
    return value;
  }

  function askForCode() {
    if (codeNeeded) return;
    codeNeeded = true;
    $('call-code').value = savedCode();
    $('code-row').hidden = false;
  }

  function requestToken(role, placing) {
    var url = '/token?role=' + role + (pair ? '&pair=' + pair : '') + (placing ? '&placing=1' : '');
    var code = placing && codeNeeded ? $('call-code').value.trim() : '';
    return fetch(url, { cache: 'no-store', headers: code ? { 'x-access-code': code } : {} }).then(function (res) {
      return res
        .json()
        .catch(function () {
          return {};
        })
        .then(function (body) {
          if (res.ok) {
            if (role === 'renter') pair = body.pair;
            if (body.codeNeeded) askForCode();
            return body.token;
          }
          if (body.error === 'out_of_credit') {
            throw new Error('The phone credit for this demo is used up. You can still watch the sample call.');
          }
          if (res.status === 503) {
            var notConfigured = new Error('Live calls are off on this server. You can still watch the sample call.');
            notConfigured.code = 'demo_not_configured';
            throw notConfigured;
          }
          if (body.error === 'access_code') {
            askForCode();
            savedCode('');
            var refused = new Error(code ? 'That code did not work. Check it and try again.' : CODE_NEEDED);
            refused.code = 'access_code';
            throw refused;
          }
          if (body.error === 'daily_limit') {
            throw new Error("Today's demo calls are used up. Watch the sample call, or try again tomorrow.");
          }
          if (res.status === 429) throw new Error('Too many demo calls from your network. Try again in an hour.');
          throw new Error('Could not start the phone (' + (body.error || res.status) + '). Try again.');
        });
    });
  }

  function newDevice(token) {
    if (typeof Twilio === 'undefined') throw new Error('The calling library did not load. Check your connection and reload the page.');
    return new Twilio.Device(token, { logLevel: 'error' });
  }

  function callErrorText(error) {
    var code = error && error.code;
    if (code === 31401 || code === 31402 || (error && error.name === 'NotAllowedError')) {
      return 'Your browser is blocking the microphone. Allow it for this page, then call again.';
    }
    return (error && error.message) || String(error);
  }

  function setRemoteAudio(call, enabled) {
    var stream = typeof call.getRemoteStream === 'function' ? call.getRemoteStream() : null;
    if (!stream) return;
    stream.getAudioTracks().forEach(function (track) {
      track.enabled = enabled;
    });
  }

  function watchVolume(call, show) {
    var heard = 0;
    var timer = setInterval(function () {
      var media = call._mediaHandler;
      var pc = media && media.version && media.version.pc;
      if (!pc || pc.signalingState === 'closed') return;
      pc.getStats()
        .then(function (report) {
          heard = 0;
          report.forEach(function (entry) {
            if (entry.type === 'inbound-rtp' && entry.kind === 'audio' && entry.audioLevel) heard = Math.sqrt(entry.audioLevel) * 0.8;
          });
        })
        .catch(function () {
          heard = 0;
        });
    }, 150);
    ['disconnect', 'cancel', 'reject', 'error'].forEach(function (name) {
      call.on(name, function () {
        clearInterval(timer);
      });
    });
    call.on('volume', function (_input, output) {
      show(output || heard);
    });
  }

  var renter = { device: null, call: null, registered: false, epoch: 0, held: false, muted: false };

  function setMuteButton(enabled) {
    $('renter-mute').disabled = !enabled;
    $('renter-mute').setAttribute('aria-pressed', String(renter.muted));
  }

  function renterIdle(message, isError) {
    renter.call = null;
    renter.held = false;
    renter.muted = false;
    $('renter-call').disabled = false;
    setMuteButton(false);
    setRenter('idle', message, isError);
  }

  function renterUnregister() {
    renter.epoch += 1;
    if (renter.device && renter.registered) {
      renter.device.unregister().catch(function () {
        return null;
      });
    }
    renter.registered = false;
  }

  function renterListen() {
    var epoch = renter.epoch;
    var device = renter.device;
    if (!device || renter.registered) return;
    renter.registered = true;
    device
      .register()
      .then(function () {
        if (epoch === renter.epoch && !renter.call) renterIdle(callEndedText(), false);
      })
      .catch(function (error) {
        renter.registered = false;
        if (epoch === renter.epoch && !renter.call) renterIdle('Call ended. Call backs will not work: ' + callErrorText(error), true);
      });
  }

  function renterEnded(call) {
    if (renter.call !== call) return;
    renterIdle(ownerTextWaits() ? callEndedText() : 'Call ended', false);
    if (ownerTextWaits()) showPhone('owner');
    renterListen();
  }

  function renterWire(call) {
    renter.call = call;
    call.on('accept', function () {
      $('renter-call').disabled = true;
      setMuteButton(true);
      setRenter('connected', '00:00', false);
      startStatusPoll();
    });
    watchVolume(call, function (level) {
      if (!renter.held) renterUi.level(level);
    });
    call.on('disconnect', function () {
      renterEnded(call);
    });
    call.on('cancel', function () {
      renterEnded(call);
    });
    call.on('error', function (error) {
      if (renter.call === call) renterIdle('Call error: ' + callErrorText(error), true);
    });
  }

  function renterStart() {
    if (sample) stopSample();
    if (codeNeeded && !$('call-code').value.trim()) {
      renterIdle(CODE_NEEDED, true);
      $('call-code').focus();
      return;
    }
    renter.epoch += 1;
    $('renter-call').disabled = true;
    renterUi.messagesOpen = false;
    newTrip();
    clearCaptions('Connecting you to the assistant');
    resetSteps();
    setRenter('calling', 'Calling', false);
    $('renter-hangup').focus({ preventScroll: true });
    var epoch = renter.epoch;
    fetchToken('renter', true)
      .then(function (token) {
        if (epoch !== renter.epoch || renter.call) return null;
        if (codeNeeded) savedCode($('call-code').value.trim());
        if (renter.device) renter.device.destroy();
        renter.registered = false;
        renter.device = newDevice(token);
        if (!owner.device && !owner.starting) ownerStart();
        renter.device.on('error', function (error) {
          renterIdle(callErrorText(error), true);
        });
        renter.device.on('tokenWillExpire', function () {
          fetchToken('renter')
            .then(function (fresh) {
              renter.device.updateToken(fresh);
            })
            .catch(function (error) {
              if (!renter.call) renterIdle(callErrorText(error), true);
            });
        });
        renter.device.on('incoming', function (call) {
          if (sample) stopSample();
          renterWire(call);
          $('renter-call').disabled = true;
          clearCaptions('Connecting you to the assistant');
          setRenter('ringing', '', false);
          showPhone('renter');
        });
        return renter.device.connect();
      })
      .then(function (call) {
        if (!call) return;
        if (epoch !== renter.epoch) {
          call.disconnect();
          return;
        }
        renterWire(call);
      })
      .catch(function (error) {
        if (epoch !== renter.epoch || renter.call) return;
        renterIdle(callErrorText(error), true);
        if (error && error.code === 'access_code') {
          $('call-code').focus();
          $('call-code').select();
        }
      });
  }

  $('renter-call').addEventListener('click', renterStart);
  $('call-code').addEventListener('keydown', function (event) {
    if (event.key !== 'Enter' || $('renter-call').disabled) return;
    event.preventDefault();
    renterStart();
  });
  $('renter-answer').addEventListener('click', function () {
    if (!renter.call) return;
    setRenter('calling', 'Connecting', false);
    renter.call.accept();
  });
  $('renter-decline').addEventListener('click', function () {
    if (!renter.call) return;
    renter.call.reject();
    renterIdle('Call declined', false);
  });
  $('renter-hangup').addEventListener('click', function () {
    if (sample) {
      stopSample();
    } else if (renter.call) {
      renter.call.disconnect();
    } else {
      renter.epoch += 1;
      renterIdle('Call ended', false);
    }
  });
  $('renter-mute').addEventListener('click', function () {
    if (!renter.call) return;
    renter.muted = !renter.muted;
    renter.call.mute(renter.held || renter.muted);
    setMuteButton(true);
  });

  var owner = { device: null, call: null, starting: false };

  function setRenterHeld(held) {
    if (!renter.call || renter.held === held) return;
    if (held && renterUi.state !== 'connected') return;
    renter.held = held;
    renter.call.mute(held || renter.muted);
    setRemoteAudio(renter.call, !held);
    setRenter(held ? 'held' : 'connected', held ? 'On hold' : duration(renterUi.startedAt), false);
  }

  function ownerIdle(message, isError) {
    owner.call = null;
    setRenterHeld(false);
    setOwner('idle', message, isError);
    if (SCREEN[renterUi.state] === 'call') showPhone('renter');
  }

  function ownerAttach(call) {
    owner.call = call;
    function ended() {
      if (owner.call === call) ownerIdle('Rings when someone wants your car', false);
    }
    call.on('cancel', ended);
    call.on('disconnect', ended);
    watchVolume(call, function (level) {
      if (owner.call === call) ownerUi.level(level);
    });
    call.on('error', function (error) {
      if (owner.call === call) ownerIdle('Call error: ' + callErrorText(error), true);
    });
  }

  function ownerStart() {
    owner.starting = true;
    fetchToken('renter')
      .then(function () {
        return fetchToken('owner');
      })
      .then(function (token) {
        owner.device = newDevice(token);
        owner.device.on('error', function (error) {
          ownerIdle(callErrorText(error), true);
        });
        owner.device.on('tokenWillExpire', function () {
          fetchToken('owner')
            .then(function (fresh) {
              owner.device.updateToken(fresh);
            })
            .catch(function (error) {
              if (!owner.call) setOwner('idle', callErrorText(error), true);
            });
        });
        owner.device.on('incoming', function (call) {
          if (sample) stopSample();
          ownerAttach(call);
          car.answer = null;
          setOwner('ringing', '', false);
          showPhone('owner');
        });
        return owner.device.register();
      })
      .then(function () {
        owner.starting = false;
        if (!owner.call && ownerUi.state === 'idle') setOwner('idle', 'Rings when someone wants your car', false);
      })
      .catch(function (error) {
        owner.starting = false;
        if (sample) return;
        if (error && error.code === 'demo_not_configured') {
          setOwner('idle', 'Rings when someone wants your car', false);
          return;
        }
        ownerIdle(callErrorText(error), true);
      });
  }

  $('owner-answer').addEventListener('click', function () {
    if (!owner.call) return;
    setRenterHeld(true);
    owner.call.accept();
    setKeys(true);
    setOwner('connected', 'Is the car free? Press 1 for yes, 2 for no, or just say it.', false);
  });
  $('owner-decline').addEventListener('click', function () {
    if (!owner.call) return;
    owner.call.reject();
    ownerIdle('Call declined', false);
  });
  $('owner-hangup').addEventListener('click', function () {
    if (sample) stopSample();
    else if (owner.call) owner.call.disconnect();
  });

  ['1', '2'].forEach(function (digit) {
    $('owner-key-' + digit).addEventListener('click', function () {
      if (!owner.call) return;
      owner.call.sendDigits(digit);
      $('owner-key-' + digit).classList.add('pressed');
      if (digit === '1') {
        car.answer = 'yes';
        setKeys(false);
        owner.call.mute(true);
        setRemoteAudio(owner.call, false);
        setRenterHeld(false);
        showPhone('renter');
        $('owner-status').textContent = 'You said the car is free. Thank you.';
      } else {
        $('owner-status').textContent = 'You said it is not free. Say when it will be, or press 2 again to skip.';
      }
    });
  });

  var SAMPLE_CAR = 'Honda Civic 2021';
  var SAMPLE = [
    [0, 'renter', 'calling'],
    [1500, 'renter', 'connected'],
    [
      400,
      'assistant',
      "Hello, and thank you for calling RentUrRide. I'm an AI assistant, and our calls are recorded for quality purposes. What car do you need, and when?",
    ],
    [6800, 'caller', 'An automatic near East Legon, Friday morning to Sunday evening.'],
    [1300, 'step', 'search', 'Automatic cars near East Legon'],
    [700, 'assistant', 'I have a white ' + SAMPLE_CAR + ' in East Legon for 480 cedis a day. Shall I ask the owner if it is free?'],
    [4600, 'caller', 'Yes please.'],
    [1100, 'step', 'hold', 'Held the ' + SAMPLE_CAR],
    [300, 'step', 'owner_call', 'Asking about the ' + SAMPLE_CAR],
    [300, 'assistant', "I'm calling the owner now. Stay on the line."],
    [1200, 'owner', 'ringing'],
    [3000, 'owner', 'connected'],
    [3400, 'press'],
    [1300, 'owner', 'idle'],
    [500, 'assistant', 'Good news, the owner says it is free. I have sent you the link to pay.'],
    [900, 'step', 'payment_link', 'Sent after the owner said yes'],
    [200, 'message'],
    [4200, 'open'],
  ];

  function sampleStep(step) {
    var kind = step[1];
    if (kind === 'renter') setRenter(step[2], step[2] === 'calling' ? 'Calling' : '00:00', false);
    if (kind === 'assistant' || kind === 'caller') {
      addCaption(kind, step[2]);
      sample.talkingUntil = kind === 'assistant' ? Date.now() + Math.min(3800, step[2].length * 45) : 0;
    }
    if (kind === 'step') markStep(step[2], step[3]);
    if (kind === 'owner') {
      if (step[2] === 'connected') {
        setKeys(true);
        setRenter('held', 'On hold', false);
      }
      setOwner(
        step[2],
        step[2] === 'connected' ? 'Is the car free? Press 1 for yes, 2 for no.' : 'Rings when someone wants your car',
        false,
      );
      showPhone(step[2] === 'idle' ? 'renter' : 'owner');
      if (step[2] === 'idle') setRenter('connected', duration(renterUi.startedAt), false);
    }
    if (kind === 'press') {
      car.answer = 'yes';
      renderRenter();
      $('owner-key-1').classList.add('pressed');
      setKeys(false);
      $('owner-status').textContent = 'You said the car is free. Thank you.';
    }
    if (kind === 'message') addMessage({ car: SAMPLE_CAR }, true);
    if (kind === 'open') openMessages(true);
  }

  function runSample(index) {
    if (!sample) return;
    if (index >= SAMPLE.length) {
      sample.timer = setTimeout(function () {
        $('sample-toggle').textContent = 'Close the sample';
        $('sample-note').textContent = 'Now try a real call';
      }, 600);
      return;
    }
    sample.timer = setTimeout(function () {
      sampleStep(SAMPLE[index]);
      runSample(index + 1);
    }, SAMPLE[index][0]);
  }

  function removeSampleMessages() {
    document.querySelectorAll('#thread [data-sample]').forEach(function (el) {
      el.remove();
    });
    $('thread-empty').hidden = Boolean(document.querySelector('.sms'));
    $('thread-note').hidden = !$('thread-empty').hidden;
    $('sms-notice').hidden = true;
    $('msg-badge').hidden = true;
    $('msg-badge').textContent = '';
  }

  function stopSample() {
    if (!sample) return;
    clearTimeout(sample.timer);
    clearInterval(sample.meter);
    sample = null;
    removeSampleMessages();
    resetSteps();
    clearCaptions('');
    setKeys(true);
    renterUi.messagesOpen = false;
    setOwner('idle', 'Rings when someone wants your car', false);
    setRenter('idle', 'Uses your microphone. Headphones help. Calls are recorded.', false);
    showPhone('renter');
    $('sample-toggle').textContent = 'Watch a sample call';
    $('sample-note').textContent = 'No microphone needed';
  }

  function startSample() {
    if (renter.call || owner.call || renterUi.state !== 'idle') return;
    resetSteps();
    clearCaptions('');
    renterUi.messagesOpen = false;
    newTrip();
    showPhone('renter');
    sample = { timer: null, meter: null, talkingUntil: 0 };
    sample.meter = setInterval(function () {
      if (sample) renterUi.level(Date.now() < sample.talkingUntil ? 0.12 + Math.random() * 0.35 : 0);
    }, 120);
    $('sample-toggle').textContent = 'Stop the sample';
    $('sample-note').textContent = 'Sample only, nobody is called';
    runSample(0);
  }

  $('owner-text-yes').addEventListener('click', function () {
    answerOwnerText('yes');
  });
  $('owner-text-no').addEventListener('click', function () {
    answerOwnerText('no');
  });
  $('sample-toggle').addEventListener('click', function () {
    if (sample) stopSample();
    else startSample();
  });
  $('sms-notice').addEventListener('click', function () {
    openMessages(true);
  });
  $('open-messages').addEventListener('click', function () {
    openMessages(true);
  });
  $('close-messages').addEventListener('click', function () {
    openMessages(false);
  });
  $('back-to-call').addEventListener('click', function () {
    openMessages(false);
  });
  $('tab-renter').addEventListener('click', function () {
    showPhone('renter');
  });
  $('tab-owner').addEventListener('click', function () {
    showPhone('owner');
  });
  window.addEventListener('pagehide', function () {
    stopStatusPoll();
    renterUnregister();
  });

  renderClock();
  setInterval(renderClock, 1000);
  ownerStart();
})();
