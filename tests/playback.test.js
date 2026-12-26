'use strict';
const assert=require('node:assert/strict');
const {test}=require('node:test');
const p=require('../app/web/playback-logic.js');
test('sequential advancement stops at end without repeat',()=>{assert.equal(p.nextIndex(10,9,1,false,'off'),-1)});
test('repeat-all wraps',()=>{assert.equal(p.nextIndex(10,9,1,false,'all'),0)});
test('repeat-one only repeats forward',()=>{assert.equal(p.nextIndex(10,3,1,false,'one'),3)});
test('shuffle never selects the current index',()=>{for(let i=0;i<12;i++)for(const r of [0,.25,.5,.99,1])assert.notEqual(p.nextIndex(12,i,1,true,'off',[],()=>r),i)});
test('empty queue is safe',()=>assert.equal(p.nextIndex(0,0,1,false,'off'),-1));
test('seek rejects invalid durations and clamps target',()=>{assert.equal(p.seekTarget(0.5,NaN),null);assert.equal(p.seekTarget(2,100),100);assert.equal(p.seekTarget(-1,100),0)});
test('only HTTP(S) URLs are playable',()=>{assert.equal(p.playableUrl('file:///private'),false);assert.equal(p.playableUrl('javascript:alert(1)'),false);assert.equal(p.playableUrl('https://example.com/audio'),true)});

test('playlist shuffle keeps every occurrence and leaves the source order intact',()=>{
 const tracks=['a','a','b','c'];
 assert.deepEqual(p.shuffledTracks(tracks,()=>0),['a','b','c','a']);
 assert.deepEqual(tracks,['a','a','b','c']);
 assert.deepEqual(p.shuffledTracks([]),[]);
});
