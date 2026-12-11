/* Doorman.ai widget: chat and voice for website visitors. No dependencies. */
( function () {
	'use strict';
	const cfg = window.DoormanAi;
	if ( ! cfg || document.querySelector( 'doorman-ai-widget' ) ) {
		return;
	}
	const t = cfg.text;
	const RATE = 24000;
	const POSITIONS = [ 'bottom-right', 'bottom-left', 'bottom-center', 'middle-right', 'middle-left' ];
	const position = POSITIONS.indexOf( cfg.position ) === -1 ? 'bottom-right' : cfg.position;

	const css = `
:host { all: initial; position: fixed; right: 20px; bottom: 20px; z-index: 2147483000;
	font: 15px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #111827; }
:host(.bottom-left) { right: auto; left: 20px; }
:host(.bottom-center) { right: auto; left: 50%; transform: translateX(-50%); }
:host(.middle-right) { bottom: auto; top: 50%; transform: translateY(-50%); }
:host(.middle-left) { right: auto; bottom: auto; left: 20px; top: 50%; transform: translateY(-50%); }
* { box-sizing: border-box; }
button { font: inherit; cursor: pointer; border: 0; }
button:focus-visible, textarea:focus-visible { outline: 2px solid var(--fd); outline-offset: 2px; }
.launch { width: 56px; height: 56px; border-radius: 50%; background: var(--fd); color: #fff;
	display: grid; place-items: center; box-shadow: 0 6px 20px rgba(0,0,0,.22); margin-left: auto; }
:host(.bottom-left) .launch { margin-left: 0; margin-right: auto; }
:host(.bottom-center) .launch { margin-left: auto; margin-right: auto; }
:host(.middle-right) .wrap { display: flex; flex-direction: row; align-items: center; }
:host(.middle-left) .wrap { display: flex; flex-direction: row-reverse; align-items: center; }
:host(.middle-right) .launch, :host(.middle-left) .launch { margin-left: 0; margin-right: 0; flex: none; }
.launch svg { width: 26px; height: 26px; }
.panel { display: none; flex-direction: column; width: min(380px, calc(100vw - 40px));
	height: min(560px, calc(100vh - 110px)); margin-bottom: 12px; background: #fff; border-radius: 16px;
	box-shadow: 0 12px 40px rgba(0,0,0,.24); overflow: hidden; }
/* 108px: 20px edges, the 56px launcher, and the 12px gap, so a side panel stays on screen. */
:host(.middle-right) .panel, :host(.middle-left) .panel {
	width: min(380px, calc(100vw - 108px)); height: min(560px, calc(100vh - 40px)); margin-bottom: 0; }
:host(.middle-right) .panel { margin-right: 12px; }
:host(.middle-left) .panel { margin-left: 12px; }
.open .panel { display: flex; }
header { background: var(--fd); color: #fff; padding: 14px 16px; display: flex; align-items: center; gap: 10px; }
header div { flex: 1; min-width: 0; }
header strong { display: block; font-size: 16px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
header small { opacity: .85; font-size: 12px; }
header button { background: transparent; color: #fff; font-size: 22px; line-height: 1; padding: 4px 8px; border-radius: 8px; }
.log { flex: 1; overflow-y: auto; padding: 14px; display: flex; flex-direction: column; gap: 8px; background: #f9fafb; }
.msg { max-width: 85%; padding: 9px 12px; border-radius: 14px; white-space: pre-wrap; overflow-wrap: anywhere; }
.msg a { color: inherit; }
.bot a { color: var(--fd); text-decoration: underline; }
.bot { background: #fff; border: 1px solid #e5e7eb; align-self: flex-start; border-bottom-left-radius: 4px; }
.me { background: var(--fd); color: #fff; align-self: flex-end; border-bottom-right-radius: 4px; }
.note { align-self: center; font-size: 12.5px; color: #6b7280; text-align: center; }
.typing { color: #6b7280; }
form { display: flex; gap: 8px; padding: 10px; border-top: 1px solid #e5e7eb; background: #fff; align-items: flex-end; }
textarea { flex: 1; resize: none; border: 1px solid #d1d5db; border-radius: 12px; padding: 9px 12px;
	font: inherit; color: inherit; background: #fff; max-height: 110px; min-height: 40px; }
form button { height: 40px; padding: 0 14px; border-radius: 12px; background: var(--fd); color: #fff; font-weight: 600; }
form button.ghost { background: #f3f4f6; color: #111827; display: inline-flex; align-items: center; gap: 6px; }
form button.live { background: #b91c1c; color: #fff; }
form button:disabled { opacity: .55; cursor: default; }
form svg { width: 18px; height: 18px; }
@media (max-width: 520px) {
	:host(.middle-right), :host(.middle-left) { top: auto; bottom: 20px; transform: none; }
	:host(.middle-right) .wrap, :host(.middle-left) .wrap { flex-direction: column; align-items: stretch; }
	:host(.middle-right) .panel, :host(.middle-left) .panel {
		width: min(380px, calc(100vw - 40px)); height: min(560px, calc(100vh - 110px)); margin: 0 0 12px; }
	:host(.middle-right) .launch { margin-left: auto; }
	:host(.middle-left) .launch { margin-left: 0; margin-right: auto; }
}
@media (prefers-reduced-motion: no-preference) { .panel { animation: fd-in .16s ease-out; } }
@keyframes fd-in { from { opacity: 0; transform: translateY(8px); } }
`;
	const icon = {
		chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/></svg>',
		mic: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>',
	};

	class Widget extends HTMLElement {
		connectedCallback() {
			this.classList.add( position );
			const root = this.attachShadow( { mode: 'open' } );
			this.style.setProperty( '--fd', cfg.color );
			root.innerHTML = `<style>${ css }</style>
<div class="wrap">
	<section class="panel" role="dialog" aria-label="${ esc( t.title ) }">
		<header><div><strong>${ esc( t.title ) }</strong><small>${ esc( t.subtitle ) }</small></div>
			<button type="button" class="x" aria-label="${ esc( t.close ) }">&times;</button></header>
		<div class="log" aria-live="polite"></div>
		<form>
			${ cfg.chat ? `<textarea rows="1" maxlength="2000" aria-label="${ esc( t.input ) }" placeholder="${ esc( t.input ) }"></textarea>` : '' }
			${ cfg.voice ? `<button type="button" class="ghost talk">${ icon.mic }<span>${ esc( t.talk ) }</span></button>` : '' }
			${ cfg.chat ? `<button type="submit">${ esc( t.send ) }</button>` : '' }
		</form>
	</section>
	<button type="button" class="launch" aria-label="${ esc( t.open ) }" aria-expanded="false">${ icon.chat }</button>
</div>`;
			this.wrap = root.querySelector( '.wrap' );
			this.log = root.querySelector( '.log' );
			this.input = root.querySelector( 'textarea' );
			this.talk = root.querySelector( '.talk' );
			this.history = [];
			this.chatId = chatId();
			this.call = null;

			const launch = root.querySelector( '.launch' );
			const toggle = ( open ) => {
				this.wrap.classList.toggle( 'open', open );
				launch.setAttribute( 'aria-expanded', String( open ) );
				if ( open ) {
					if ( ! this.log.children.length ) {
						this.add( 'bot', t.greeting );
					}
					( this.input || this.talk ).focus();
				} else if ( this.call ) {
					this.endCall();
				}
			};
			launch.addEventListener( 'click', () => toggle( ! this.wrap.classList.contains( 'open' ) ) );
			root.querySelector( '.x' ).addEventListener( 'click', () => { toggle( false ); launch.focus(); } );
			root.addEventListener( 'keydown', ( e ) => {
				if ( e.key === 'Escape' ) { toggle( false ); launch.focus(); }
			} );
			root.querySelector( 'form' ).addEventListener( 'submit', ( e ) => { e.preventDefault(); this.send(); } );
			if ( this.input ) {
				this.input.addEventListener( 'keydown', ( e ) => {
					if ( e.key === 'Enter' && ! e.shiftKey && ! e.isComposing ) { e.preventDefault(); this.send(); }
				} );
			}
			if ( this.talk ) {
				this.talk.addEventListener( 'click', () => ( this.call ? this.endCall() : this.startCall() ) );
			}

			// Any link to #doorman-chat on this page, or any element with the class
			// doorman-ai-open, opens the chat. Capture phase, so a theme's own handler
			// for # links (smooth scrolling, say) can't swallow the click first.
			// A link can also ask a question for the visitor: #doorman-chat=Your question,
			// or a data-doorman-ask attribute. With the "send the link's text" setting on,
			// a plain #doorman-chat link sends its own text.
			document.addEventListener( 'click', ( e ) => {
				const el = e.target && e.target.closest ? e.target.closest( 'a[href*="#doorman-chat"], .doorman-ai-open' ) : null;
				if ( ! el || this.contains( el ) ) {
					return;
				}
				let question = null;
				if ( el.tagName === 'A' ) {
					const url = new URL( el.href, location.href );
					question = fromHash( url.hash );
					if ( url.origin + url.pathname !== location.origin + location.pathname ) {
						return; // A link to another page: let it go there; the hash opens the chat on arrival.
					}
					if ( null === question && ! el.classList.contains( 'doorman-ai-open' ) ) {
						return;
					}
				}
				e.preventDefault();
				toggle( true );
				const attr = el.getAttribute( 'data-doorman-ask' );
				if ( attr && attr.trim() ) {
					question = attr;
				} else if ( ! question && cfg.askLinkText ) {
					question = ( el.textContent || el.getAttribute( 'aria-label' ) || '' ).replace( /\s+/g, ' ' );
				}
				this.ask( question );
			}, true );
			const arrival = fromHash( location.hash );
			if ( null !== arrival ) {
				toggle( true );
				if ( arrival ) {
					// Drop the question from the address, so a reload doesn't ask it again.
					history.replaceState( null, '', location.pathname + location.search + '#doorman-chat' );
					this.ask( arrival );
				}
			}
		}

		/** Sends a question for the visitor, once per page view, if chat is on and nothing is in flight. */
		ask( question ) {
			const text = ( question || '' ).trim().slice( 0, 500 );
			if ( ! text || ! this.input || this.busy ) {
				return;
			}
			this.asked = this.asked || new Set();
			if ( this.asked.has( text ) ) {
				return; // The same button clicked again: the answer is already in the chat.
			}
			this.asked.add( text );
			this.input.value = text;
			this.send();
		}

		add( kind, text ) {
			const el = document.createElement( 'div' );
			el.className = kind === 'note' ? 'note' : 'msg ' + kind;
			if ( kind === 'bot' ) {
				linkify( el, text );
			} else {
				el.textContent = text;
			}
			this.log.appendChild( el );
			this.log.scrollTop = this.log.scrollHeight;
			return el;
		}

		// ------------------------------------------------------------ chat

		async send() {
			const text = this.input ? this.input.value.trim() : '';
			if ( ! text || this.busy ) {
				return;
			}
			this.input.value = '';
			if ( this.call ) {
				// Voice text stays out of the chat history. A later chat must not resend it to another provider.
				// Queue it until the voice agent can take it, in the order it was typed.
				const ready = this.call.ws && this.call.ws.readyState === 1 && ( this.call.provider !== 'deepgram' || this.call.ready );
				if ( ready ) {
					this.add( 'me', text );
					this.sendVoiceText( this.call, text );
				} else {
					this.call.queued.push( text );
				}
				return;
			}
			this.add( 'me', text );
			this.history.push( { role: 'user', content: text } );
			this.postChat();
		}

		/** Sends the current chat history. */
		postChat() {
			this.postMessages( chatWindow( this.history ) );
		}

		/**
		 * A call ended before it took these lines. Put them back in the box so the visitor
		 * can send them as chat or delete them. Nothing is posted on its own.
		 */
		returnToVisitor( queued ) {
			let rest = queued.slice();
			while ( rest.length && rest.join( '\n' ).length > 2000 ) {
				rest = rest.slice( 1 );
			}
			const text = rest.join( '\n' );
			if ( this.input && text ) {
				this.input.value = text;
			}
			this.add( 'note', t.error );
		}

		async postMessages( messages ) {
			if ( this.busy || ! cfg.chat || ! messages.length ) {
				return;
			}
			this.busy = true;
			const typing = this.add( 'bot typing', '…' );
			try {
				const res = await fetch( cfg.rest + 'chat', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify( { messages: messages, conversation: this.chatId, ...( cfg.leads ? { page: pageUrl() } : {} ) } ),
				} );
				const data = await res.json();
				const reply = data.reply || data.message || t.error;
				typing.className = 'msg bot';
				typing.textContent = '';
				linkify( typing, reply );
				if ( data.reply && ! data.unavailable ) {
					this.history.push( { role: 'assistant', content: reply } );
				}
				this.noteLead( data );
			} catch ( err ) {
				typing.className = 'note';
				typing.textContent = t.error;
			}
			this.busy = false;
			this.log.scrollTop = this.log.scrollHeight;
		}

		// ------------------------------------------------------------ voice

		async startCall() {
			const call = ( this.call = { nodes: [], playing: [], playAt: 0, provider: 'xai', pending: [], queued: [], cancelled: {} } );
			this.talk.classList.add( 'live' );
			this.talk.querySelector( 'span' ).textContent = t.stop;
			const status = this.add( 'note', t.connecting );
			try {
				call.stream = await navigator.mediaDevices.getUserMedia( { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } } );
			} catch ( err ) {
				if ( this.call !== call ) {
					return;
				}
				status.textContent = t.mic;
				return this.endCall( true );
			}
			if ( this.call !== call ) {
				this.dropCall( call );
				return;
			}
			try {
				const res = await fetch( cfg.rest + 'voice/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' } );
				const data = await res.json();
				if ( this.call !== call ) {
					this.dropCall( call );
					return;
				}
				if ( ! res.ok ) {
					status.textContent = data.message || t.error;
					return this.endCall( true );
				}
				call.provider = data.provider === 'deepgram' ? 'deepgram' : 'xai';
				call.ctx = new AudioContext( { sampleRate: data.sample_rate || RATE } );
				await call.ctx.audioWorklet.addModule( cfg.worklet );
				if ( this.call !== call ) {
					this.dropCall( call );
					return;
				}
				if ( call.provider === 'deepgram' ) {
					this.openDeepgram( call, data, status );
				} else {
					this.openXai( call, data, status );
				}
			} catch ( err ) {
				if ( this.call !== call ) {
					this.dropCall( call );
					return;
				}
				status.textContent = t.error;
				this.endCall( true );
			}
		}

		/** Stops a call the visitor already left, without touching a newer one. */
		dropCall( call ) {
			clearTimeout( call.timer );
			clearInterval( call.keepAlive );
			if ( call.ws && call.ws.readyState < 2 ) {
				call.ws.close();
			}
			if ( call.stream ) {
				call.stream.getTracks().forEach( ( track ) => track.stop() );
			}
			call.nodes.forEach( ( n ) => { try { n.disconnect(); } catch ( err ) {} } );
			if ( call.ctx && call.ctx.state !== 'closed' ) {
				try { call.ctx.close(); } catch ( err ) {}
			}
		}

		sendVoiceText( call, text ) {
			if ( call.provider === 'deepgram' ) {
				call.ws.send( JSON.stringify( { type: 'InjectUserMessage', content: text } ) );
				return;
			}
			call.ws.send( JSON.stringify( { type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [ { type: 'input_text', text } ] } } ) );
			call.ws.send( JSON.stringify( { type: 'response.create' } ) );
		}

		flushQueued( call ) {
			const waiting = call.queued.splice( 0 );
			waiting.forEach( ( text ) => {
				if ( call.ws && call.ws.readyState === 1 ) {
					this.add( 'me', text );
					this.sendVoiceText( call, text );
				} else {
					call.queued.push( text );
				}
			} );
		}

		/** xAI realtime: one JSON socket, base64 PCM in and out. Unchanged for existing sites. */
		openXai( call, data, status ) {
			const ws = ( call.ws = new WebSocket( data.url, [ 'xai-client-secret.' + data.token ] ) );
			ws.onopen = () => {
				if ( this.call !== call ) {
					this.dropCall( call );
					return;
				}
				ws.send( JSON.stringify( { type: 'session.update', session: data.session } ) );
				this.attachMic( call, ( audio ) => {
					if ( ws.readyState === 1 ) {
						ws.send( JSON.stringify( { type: 'input_audio_buffer.append', audio: toBase64( audio ) } ) );
					}
				} );
				status.textContent = t.listening;
				this.flushQueued( call );
				call.timer = setTimeout( () => { if ( this.call === call ) { this.endCall(); } }, data.max_seconds * 1000 );
			};
			ws.onmessage = ( e ) => this.onVoiceEvent( call, e );
			ws.onerror = () => { status.textContent = t.error; };
			ws.onclose = () => { if ( this.call === call ) { this.endCall(); } };
		}

		/**
		 * Deepgram Voice Agent: bearer subprotocol, Settings after Welcome, raw PCM after
		 * SettingsApplied. Message names match src/voice/deepgram.ts.
		 */
		openDeepgram( call, data, status ) {
			if ( ! data.url || ! data.token || ! data.settings ) {
				status.textContent = t.error;
				return this.endCall( true );
			}
			const protocols = Array.isArray( data.protocols ) && data.protocols.length ? data.protocols : [ 'bearer', data.token ];
			const ws = ( call.ws = new WebSocket( data.url, protocols ) );
			ws.binaryType = 'arraybuffer';
			call.ready = false;
			call.welcomed = false;
			call.lastAudioAt = 0;
			// KeepAlive when no mic audio has gone out for 5 seconds, including after the mic stalls.
			// Never before Welcome. That is inside the gap before Deepgram closes a silent socket.
			call.keepAlive = setInterval( () => {
				if ( this.call !== call ) {
					this.dropCall( call );
					return;
				}
				const quiet = ! call.lastAudioAt || Date.now() - call.lastAudioAt >= 5000;
				if ( ws.readyState === 1 && call.welcomed && quiet ) {
					ws.send( JSON.stringify( { type: 'KeepAlive' } ) );
				}
			}, 5000 );
			ws.onopen = () => {
				if ( this.call !== call ) {
					this.dropCall( call );
					return;
				}
				call.timer = setTimeout( () => { if ( this.call === call ) { this.endCall(); } }, data.max_seconds * 1000 );
			};
			ws.onmessage = ( e ) => this.onDeepgramEvent( call, e, status, data );
			ws.onerror = () => { status.textContent = t.error; };
			ws.onclose = () => { if ( this.call === call ) { this.endCall(); } };
		}

		attachMic( call, onAudio ) {
			const source = call.ctx.createMediaStreamSource( call.stream );
			const mic = new AudioWorkletNode( call.ctx, 'doorman-ai-mic' );
			mic.port.onmessage = ( e ) => onAudio( e.data );
			source.connect( mic );
			call.nodes.push( source, mic );
		}

		onVoiceEvent( call, e ) {
			let ev;
			try { ev = JSON.parse( e.data ); } catch ( err ) { return; }
			const type = ev.type || '';
			if ( type === 'response.output_audio.delta' || type === 'response.audio.delta' ) {
				this.play( call, ev.delta );
			} else if ( type === 'input_audio_buffer.speech_started' ) {
				// The visitor started talking: stop what the assistant is saying.
				this.stopPlayback( call );
			} else if ( /^response\.(output_)?audio_transcript\.delta$/.test( type ) && typeof ev.delta === 'string' ) {
				if ( ! call.bubble ) {
					call.bubble = this.add( 'bot', '' );
				}
				call.bubble.textContent += ev.delta;
				this.log.scrollTop = this.log.scrollHeight;
			} else if ( type === 'response.done' ) {
				call.bubble = null;
			} else if ( type === 'response.function_call_arguments.done' && ev.name === 'search_site' ) {
				this.searchSite( call, ev );
			} else if ( type === 'response.function_call_arguments.done' && ev.name === 'capture_lead' ) {
				this.captureLead( call, ev );
			} else if ( type === 'error' ) {
				this.add( 'note', t.error );
			}
		}

		onDeepgramEvent( call, e, status, data ) {
			if ( this.call !== call ) {
				return;
			}
			if ( typeof e.data !== 'string' ) {
				if ( e.data instanceof ArrayBuffer && e.data.byteLength >= 2 ) {
					const bytes = new Uint8Array( e.data );
					this.playPcm( call, new Int16Array( bytes.buffer, bytes.byteOffset, bytes.byteLength >> 1 ) );
				}
				return;
			}
			let msg;
			try { msg = JSON.parse( e.data ); } catch ( err ) { return; }
			const type = msg.type || '';
			if ( type === 'Welcome' && ! call.welcomed ) {
				call.welcomed = true;
				call.ws.send( JSON.stringify( data.settings ) );
				// Capture the mic now, but hold the frames until SettingsApplied. Deepgram drops earlier audio.
				this.attachMic( call, ( audio ) => {
					if ( ! call.ws || call.ws.readyState !== 1 ) {
						return;
					}
					if ( ! call.ready ) {
						call.pending.push( audio );
						if ( call.pending.length > 30 ) {
							call.pending.shift();
						}
						return;
					}
					call.lastAudioAt = Date.now();
					call.ws.send( audio );
				} );
			} else if ( type === 'SettingsApplied' && ! call.ready ) {
				call.ready = true;
				call.pending.forEach( ( audio ) => {
					if ( call.ws && call.ws.readyState === 1 ) {
						call.ws.send( audio );
						call.lastAudioAt = Date.now();
					}
				} );
				call.pending = [];
				status.textContent = t.listening;
				this.flushQueued( call );
			} else if ( type === 'UserStartedSpeaking' ) {
				this.stopPlayback( call );
			} else if ( type === 'ConversationText' && ( msg.conversational_behavior === undefined || msg.conversational_behavior === 'default' ) && typeof msg.content === 'string' && msg.content.trim() !== '' ) {
				if ( msg.role === 'assistant' ) {
					this.add( 'bot', msg.content );
				} else if ( msg.role === 'user' ) {
					const last = this.history.length ? this.history[ this.history.length - 1 ] : null;
					if ( ! last || last.role !== 'user' || last.content !== msg.content ) {
						this.add( 'me', msg.content );
					}
				}
			} else if ( type === 'FunctionCallRequest' && Array.isArray( msg.functions ) ) {
				msg.functions.forEach( ( fn ) => this.onDeepgramFunction( call, fn ) );
			} else if ( type === 'FunctionCallCancelled' && Array.isArray( msg.functions ) ) {
				msg.functions.forEach( ( fn ) => { if ( fn && fn.id ) { call.cancelled[ fn.id ] = true; } } );
			} else if ( type === 'Error' ) {
				this.add( 'note', t.error );
			}
		}

		async onDeepgramFunction( call, fn ) {
			if ( ! fn || fn.client_side === false || typeof fn.id !== 'string' || typeof fn.name !== 'string' ) {
				return;
			}
			if ( fn.name === 'capture_lead' ) {
				const data = await this.submitLead( parseArgs( fn.arguments ), call );
				this.answerFunction( call, fn, JSON.stringify( leadOutput( data ) ) );
				return;
			}
			if ( fn.name !== 'search_site' ) {
				this.answerFunction( call, fn, JSON.stringify( { error: 'Unknown tool.' } ) );
				return;
			}
			let output = { pages: [] };
			try {
				const raw = typeof fn.arguments === 'string' ? ( fn.arguments || '{}' ) : JSON.stringify( fn.arguments || {} );
				const q = JSON.parse( raw ).query || '';
				const res = await fetch( cfg.rest + 'search?q=' + encodeURIComponent( q ) );
				if ( res.ok ) { output = await res.json(); }
			} catch ( err ) {}
			this.answerFunction( call, fn, JSON.stringify( output ) );
		}

		answerFunction( call, fn, content ) {
			if ( call.cancelled[ fn.id ] || this.call !== call || ! call.ws || call.ws.readyState !== 1 ) {
				return;
			}
			const msg = { type: 'FunctionCallResponse', id: fn.id, name: fn.name, content: content };
			if ( fn.thought_signature ) {
				msg.thought_signature = fn.thought_signature;
			}
			call.ws.send( JSON.stringify( msg ) );
		}

		stopPlayback( call ) {
			call.playing.forEach( ( n ) => { try { n.stop(); } catch ( err ) {} } );
			call.playing = [];
			call.playAt = 0;
		}

		async searchSite( call, ev ) {
			let output = { pages: [] };
			try {
				const q = JSON.parse( ev.arguments || '{}' ).query || '';
				const res = await fetch( cfg.rest + 'search?q=' + encodeURIComponent( q ) );
				if ( res.ok ) { output = await res.json(); }
			} catch ( err ) {}
			if ( call.ws.readyState === 1 ) {
				call.ws.send( JSON.stringify( { type: 'conversation.item.create', item: { type: 'function_call_output', call_id: ev.call_id, output: JSON.stringify( output ) } } ) );
				call.ws.send( JSON.stringify( { type: 'response.create' } ) );
			}
		}

		async captureLead( call, ev ) {
			const data = await this.submitLead( parseArgs( ev.arguments ), call );
			if ( call.ws && call.ws.readyState === 1 ) {
				call.ws.send( JSON.stringify( { type: 'conversation.item.create', item: { type: 'function_call_output', call_id: ev.call_id, output: JSON.stringify( leadOutput( data ) ) } } ) );
				call.ws.send( JSON.stringify( { type: 'response.create' } ) );
			}
		}

		/** Shows a confirmation when a handoff was stored, and returns what the voice model should say. */
		noteLead( data ) {
			if ( ! data || ! data.saved ) {
				return;
			}
			if ( data.delivered && t.sent ) {
				this.add( 'note', t.sent );
			} else if ( t.saved ) {
				this.add( 'note', t.saved );
			}
		}

		async submitLead( args, call ) {
			let data = { ok: false, saved: false, delivered: false, message: t.error };
			try {
				const res = await fetch( cfg.rest + 'leads', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify( {
						email: args.email || '',
						name: args.name || '',
						phone: args.phone || '',
						summary: args.summary || '',
						page: pageUrl(),
						channel: 'voice',
					} ),
				} );
				const body = await res.json();
				data = body && typeof body === 'object' ? body : data;
			} catch ( err ) {}
			// A later call must not show a confirmation for a request this call did not start.
			if ( ! call || this.call === call || this.call === null ) {
				this.noteLead( data );
			}
			return data;
		}

		play( call, base64 ) {
			if ( ! base64 || ! call.ctx ) {
				return;
			}
			const bytes = Uint8Array.from( atob( base64 ), ( c ) => c.charCodeAt( 0 ) );
			this.playPcm( call, new Int16Array( bytes.buffer, 0, bytes.length >> 1 ) );
		}

		playPcm( call, pcm ) {
			if ( ! pcm.length || ! call.ctx ) {
				return;
			}
			const buffer = call.ctx.createBuffer( 1, pcm.length, RATE );
			const out = buffer.getChannelData( 0 );
			for ( let i = 0; i < pcm.length; i++ ) { out[ i ] = pcm[ i ] / 0x8000; }
			const node = call.ctx.createBufferSource();
			node.buffer = buffer;
			node.connect( call.ctx.destination );
			call.playAt = Math.max( call.playAt, call.ctx.currentTime + 0.03 );
			node.start( call.playAt );
			call.playAt += buffer.duration;
			call.playing.push( node );
			node.onended = () => { call.playing = call.playing.filter( ( n ) => n !== node ); };
		}

		endCall( quiet ) {
			const call = this.call;
			if ( ! call ) {
				return;
			}
			const undelivered = ( call.queued || [] ).slice();
			this.call = null;
			this.dropCall( call );
			this.talk.classList.remove( 'live' );
			this.talk.querySelector( 'span' ).textContent = t.talk;
			if ( ! quiet ) { this.add( 'note', t.ended ); }
			if ( undelivered.length ) {
				this.returnToVisitor( undelivered );
			}
		}
	}

	// The chat sent to the AI: the most recent messages, cut from the start 6 at a time once there are more
	// than 16, so the start of each request stays the same for a few turns and the provider reads it from its
	// cache. Same numbers as Rest::CHAT_HISTORY and Rest::CHAT_STEP.
	function chatWindow( history ) {
		const max = 16;
		const step = 6;
		if ( history.length <= max ) {
			return history.slice();
		}
		return history.slice( Math.ceil( ( history.length - max ) / step ) * step );
	}

	// A random id for this chat, so each request in it reaches the provider's cache for it.
	function chatId() {
		if ( crypto.randomUUID ) {
			return crypto.randomUUID();
		}
		const bytes = new Uint8Array( 16 );
		crypto.getRandomValues( bytes );
		return Array.from( bytes, ( b ) => b.toString( 16 ).padStart( 2, '0' ) ).join( '' );
	}

	/** Origin and path only. A query or fragment can hold a token, and it is not stored. */
	function pageUrl() {
		return location.origin + location.pathname;
	}

	function parseArgs( raw ) {
		try {
			const text = typeof raw === 'string' ? ( raw || '{}' ) : JSON.stringify( raw || {} );
			const value = JSON.parse( text );
			return value && typeof value === 'object' ? value : {};
		} catch ( err ) {
			return {};
		}
	}

	function leadOutput( data ) {
		return {
			ok: !!( data && data.ok ),
			saved: !!( data && data.saved ),
			delivered: !!( data && data.delivered ),
			message: ( data && data.message ) || t.error,
		};
	}

	function esc( s ) {
		return String( s ).replace( /[&<>"']/g, ( c ) => ( { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ c ] ) );
	}
	/**
	 * Reads a #doorman-chat hash. Returns null when it isn't one, '' for a plain
	 * #doorman-chat, or the question in #doorman-chat=Your%20question.
	 */
	function fromHash( hash ) {
		if ( hash === '#doorman-chat' ) {
			return '';
		}
		if ( ! hash.startsWith( '#doorman-chat=' ) ) {
			return null;
		}
		const raw = hash.slice( 14 ).replace( /\+/g, ' ' );
		try {
			return decodeURIComponent( raw ).trim();
		} catch ( err ) {
			return raw.trim();
		}
	}
	/**
	 * Puts text in an element, with each http(s) address as a link that opens in a new tab.
	 * Built from text nodes and anchors, never HTML, so a reply can't inject markup.
	 */
	/**
	 * Drops sentence punctuation from the end of an address, and closing brackets that have no
	 * opening one in it: "(see https://x.com/a_(b))." keeps "https://x.com/a_(b)".
	 */
	function trimUrl( url ) {
		for ( ;; ) {
			const end = url.slice( -1 );
			if ( /[.,;:!?'"]/.test( end ) ) {
				url = url.slice( 0, -1 );
				continue;
			}
			const pair = { ')': '(', ']': '[' }[ end ];
			if ( pair && url.split( pair ).length - 1 < url.split( end ).length - 1 ) {
				url = url.slice( 0, -1 );
				continue;
			}
			return url;
		}
	}
	function linkify( el, text ) {
		const re = /https?:\/\/[^\s<>"']+/g;
		let last = 0;
		let m;
		while ( ( m = re.exec( text ) ) ) {
			let url = trimUrl( m[ 0 ] );
			if ( url.length < 9 ) {
				continue;
			}
			el.appendChild( document.createTextNode( text.slice( last, m.index ) ) );
			const a = document.createElement( 'a' );
			a.href = url;
			a.target = '_blank';
			a.rel = 'noopener';
			a.textContent = url.replace( /^https?:\/\/(www\.)?/, '' ).replace( /\/$/, '' );
			el.appendChild( a );
			last = m.index + url.length;
			re.lastIndex = last;
		}
		el.appendChild( document.createTextNode( text.slice( last ) ) );
	}
	function toBase64( buffer ) {
		const bytes = new Uint8Array( buffer );
		let s = '';
		for ( let i = 0; i < bytes.length; i += 0x8000 ) {
			s += String.fromCharCode.apply( null, bytes.subarray( i, i + 0x8000 ) );
		}
		return btoa( s );
	}

	customElements.define( 'doorman-ai-widget', Widget );
	const mount = () => document.body.appendChild( document.createElement( 'doorman-ai-widget' ) );
	if ( document.body ) { mount(); } else { document.addEventListener( 'DOMContentLoaded', mount ); }
} )();
