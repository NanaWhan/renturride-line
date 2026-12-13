(function () {
  'use strict';

  var $ = function (id) {
    return document.getElementById(id);
  };

  function setStatus(el, text, isError) {
    el.textContent = text;
    el.classList.toggle('error', Boolean(isError));
  }

  var pair = null;
  var paymentStatus = $('payment-status');
  var paymentLinkEl = $('payment-link');
  var telemetryEmpty = $('telemetry-empty');
  var telemetryList = $('telemetry-list');
  var statusPoll = null;

  function stopStatusPoll() {
    if (statusPoll) {
      clearInterval(statusPoll);
      statusPoll = null;
    }
  }

  function renderTelemetry(events) {
    if (!telemetryList || !telemetryEmpty) return;
    if (!events || events.length === 0) return;
    telemetryEmpty.hidden = true;
    telemetryList.hidden = false;
    telemetryList.textContent = '';
    events.slice(-10).forEach(function (ev) {
      var li = document.createElement('li');
      li.className = 'event-item';
      var tag = document.createElement('span');
      tag.className = 'event-step';
      tag.textContent = (ev.step || 'event').replace('_', ' ');
      li.appendChild(tag);
      var text = document.createElement('span');
      text.textContent = ev.detail;
      li.appendChild(text);
      if (typeof ev.ms === 'number') {
        var ms = document.createElement('span');
        ms.className = 'event-ms';
        ms.textContent = ev.ms + ' ms';
        li.appendChild(ms);
      }
      telemetryList.appendChild(li);
    });
  }

  function pollStatusOnce() {
    if (!pair) return;
    fetch('/demo/status?pair=' + encodeURIComponent(pair), { cache: 'no-store' })
      .then(function (res) {
        return res.ok ? res.json() : null;
      })
      .then(function (body) {
        if (!body) return;
        renderTelemetry(body.events);
        if (body.paymentLink && body.paymentLink.paymentLink && paymentStatus && paymentLinkEl) {
          var refPart = body.paymentLink.reference ? ' Ref ' + body.paymentLink.reference + ' ·' : '';
          setStatus(paymentStatus, 'Payment link ready for ' + body.paymentLink.car + '.' + refPart + ' Paystack test mode.', false);
          paymentLinkEl.href = body.paymentLink.paymentLink;
          paymentLinkEl.hidden = false;
        }
      })
      .catch(function () {
        return null;
      });
  }

  function startStatusPoll() {
    if (!pair) return;
    stopStatusPoll();
    pollStatusOnce();
    statusPoll = setInterval(pollStatusOnce, 1500);
  }

  function fetchToken(role) {
    var url = '/token?role=' + role + (pair ? '&pair=' + pair : '');
    return fetch(url, { cache: 'no-store' }).then(function (res) {
      return res
        .json()
        .catch(function () {
          return {};
        })
        .then(function (body) {
          if (res.ok) {
            if (role === 'renter') pair = body.pair;
            return body.token;
          }
          if (res.status === 503) {
            var notConfigured = new Error('Live calling needs Twilio credentials on this server. Use the preview steps to explore.');
            notConfigured.code = 'demo_not_configured';
            throw notConfigured;
          }
          if (res.status === 429) throw new Error('Too many demo sessions from your network. Please try again later.');
          throw new Error('Could not get a demo token (' + (body.error || res.status) + ').');
        });
    });
  }

  var renter = {
    panel: $('renter-panel'),
    status: $('renter-status'),
    callButton: $('renter-call'),
    hangupButton: $('renter-hangup'),
    incoming: $('renter-incoming'),
    answerButton: $('renter-answer'),
    device: null,
    call: null,
    registered: false,
    epoch: 0,
  };

  function setPanelState(panel, state) {
    if (panel) panel.setAttribute('data-state', state);
  }

  function renterIdle(text, isError) {
    renter.call = null;
    renter.callButton.disabled = false;
    renter.hangupButton.disabled = true;
    renter.incoming.hidden = true;
    setPanelState(renter.panel, 'idle');
    setStatus(renter.status, text, isError);
  }

  function renterUnregister() {
    renter.epoch += 1;
    renter.incoming.hidden = true;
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
        if (epoch === renter.epoch && !renter.call) setStatus(renter.status, 'Call ended. Waiting for a call back.', false);
      })
      .catch(function (error) {
        renter.registered = false;
        if (epoch === renter.epoch && !renter.call)
          renterIdle('Could not listen for a call back: ' + (error.message || String(error)), true);
      });
  }

  function renterWire(call) {
    renter.call = call;
    call.on('accept', function () {
      renter.hangupButton.disabled = false;
      renter.incoming.hidden = true;
      setPanelState(renter.panel, 'connected');
      setStatus(renter.status, 'Connected. Say hello to the assistant.', false);
      startStatusPoll();
    });
    call.on('disconnect', function () {
      renterIdle('Call ended', false);
      renterListen();
    });
    call.on('cancel', function () {
      renterIdle('Call ended', false);
      renterListen();
    });
    call.on('error', function (error) {
      renterIdle('Call error: ' + error.message, true);
    });
  }

  function renterStart() {
    renterUnregister();
    renter.callButton.disabled = true;
    setPanelState(renter.panel, 'calling');
    setStatus(renter.status, 'Getting ready', false);
    fetchToken('renter')
      .then(function (token) {
        if (renter.device) renter.device.destroy();
        renter.device = new Twilio.Device(token, { logLevel: 'error' });
        renter.device.on('error', function (error) {
          renterIdle('Phone error: ' + error.message, true);
        });
        renter.device.on('tokenWillExpire', function () {
          fetchToken('renter')
            .then(function (fresh) {
              renter.device.updateToken(fresh);
            })
            .catch(function (error) {
              setStatus(renter.status, 'Could not refresh the renter phone: ' + (error.message || String(error)), true);
            });
        });
        renter.device.on('incoming', function (call) {
          renterWire(call);
          renter.callButton.disabled = true;
          renter.incoming.hidden = false;
          setPanelState(renter.panel, 'ringing');
          setStatus(renter.status, 'The assistant is calling you back', false);
        });
        setStatus(renter.status, 'Calling', false);
        return renter.device.connect();
      })
      .then(function (call) {
        renterWire(call);
        renter.hangupButton.disabled = false;
      })
      .catch(function (error) {
        renterIdle(error.message || String(error), true);
      });
  }

  renter.callButton.addEventListener('click', renterStart);
  renter.answerButton.addEventListener('click', function () {
    if (renter.call) renter.call.accept();
  });
  window.addEventListener('pagehide', function () {
    stopStatusPoll();
    renterUnregister();
  });
  renter.hangupButton.addEventListener('click', function () {
    if (renter.call) renter.call.disconnect();
  });

  var owner = {
    panel: $('owner-panel'),
    status: $('owner-status'),
    incoming: $('owner-incoming'),
    keypad: $('owner-keypad'),
    answerButton: $('owner-answer'),
    device: null,
    call: null,
  };

  function setRenterHeld(held) {
    if (!renter.call) return;
    renter.call.mute(held);
    var stream = typeof renter.call.getRemoteStream === 'function' ? renter.call.getRemoteStream() : null;
    if (stream) {
      stream.getAudioTracks().forEach(function (track) {
        track.enabled = !held;
      });
    }
    setPanelState(renter.panel, held ? 'held' : 'connected');
    setStatus(renter.status, held ? 'On hold while you answer the owner phone.' : 'Connected. Say hello to the assistant.', false);
  }

  function ownerIdle(text, isError) {
    owner.call = null;
    owner.incoming.hidden = true;
    owner.keypad.hidden = true;
    setPanelState(owner.panel, 'idle');
    setRenterHeld(false);
    setStatus(owner.status, text, isError);
  }

  function ownerAttach(call) {
    owner.call = call;
    call.on('cancel', function () {
      ownerIdle('Waiting for calls', false);
    });
    call.on('disconnect', function () {
      ownerIdle('Waiting for calls', false);
    });
    call.on('error', function (error) {
      ownerIdle('Call error: ' + error.message, true);
    });
  }

  function ownerStart() {
    fetchToken('renter')
      .then(function () {
        return fetchToken('owner');
      })
      .then(function (token) {
        owner.device = new Twilio.Device(token, { logLevel: 'error' });
        owner.device.on('error', function (error) {
          ownerIdle('Phone error: ' + error.message, true);
        });
        owner.device.on('tokenWillExpire', function () {
          fetchToken('owner')
            .then(function (fresh) {
              owner.device.updateToken(fresh);
            })
            .catch(function (error) {
              setStatus(owner.status, 'Could not refresh the owner phone: ' + (error.message || String(error)), true);
            });
        });
        owner.device.on('incoming', function (call) {
          ownerAttach(call);
          setPanelState(owner.panel, 'ringing');
          setStatus(owner.status, 'Incoming call', false);
          owner.incoming.hidden = false;
        });
        return owner.device.register();
      })
      .then(function () {
        setStatus(owner.status, 'Waiting for calls', false);
      })
      .catch(function (error) {
        if (error && error.code === 'demo_not_configured') {
          ownerIdle('Waiting for calls (preview mode)', false);
          return;
        }
        ownerIdle(error.message || String(error), true);
      });
  }

  owner.answerButton.addEventListener('click', function () {
    if (!owner.call) return;
    setRenterHeld(true);
    owner.call.accept();
    owner.incoming.hidden = true;
    owner.keypad.hidden = false;
    setPanelState(owner.panel, 'connected');
    setStatus(owner.status, 'On a call. Press 1 for yes or 2 for no.', false);
  });

  function muteOwnerAudio() {
    if (!owner.call) return;
    owner.call.mute(true);
    var stream = typeof owner.call.getRemoteStream === 'function' ? owner.call.getRemoteStream() : null;
    if (stream) {
      stream.getAudioTracks().forEach(function (track) {
        track.enabled = false;
      });
    }
  }

  ['1', '2'].forEach(function (digit) {
    $('owner-key-' + digit).addEventListener('click', function () {
      if (!owner.call) return;
      owner.call.sendDigits(digit);
      if (digit === '1') {
        muteOwnerAudio();
        setRenterHeld(false);
        setStatus(owner.status, 'Confirmed. Returning to renter phone.', false);
      }
      startStatusPoll();
    });
  });

  $('owner-hangup').addEventListener('click', function () {
    if (owner.call) owner.call.disconnect();
  });

  ownerStart();
})();
