import { describe, expect, it } from 'vitest';
import { generateDockerfile } from '../../src/templates/dockerfiles';
import type { DetectionResult } from '../../src/types';

const detection = (over: Partial<DetectionResult>): DetectionResult => ({
  type: 'nodejs', hasDockerfile: false, hasCompose: false, hasDatabase: false, databases: [], needsLavalink: false,
  hasMusic: false, hasWebDashboard: false, systemDeps: [], tokenVarName: 'DISCORD_TOKEN', tokenVarDetected: true,
  isTypeScript: false, configFiles: [], ...over,
});

const from = (over: Partial<DetectionResult>): string[] =>
  generateDockerfile(detection(over)).split('\n').filter(line => line.startsWith('FROM '));

describe('the base images of a generated Dockerfile', () => {
  it('starts a JavaScript bot from Node 24 on Alpine', () => {
    expect(from({})).toEqual(['FROM node:24-alpine']);
  });

  it('starts a JavaScript bot with music or system packages from Node 24 slim', () => {
    expect(from({ hasMusic: true })).toEqual(['FROM node:24-slim']);
    expect(from({ systemDeps: ['libcairo'] })).toEqual(['FROM node:24-slim']);
  });

  it('builds and runs a TypeScript bot on Node 24 on Alpine', () => {
    expect(from({ isTypeScript: true })).toEqual(['FROM node:24-alpine AS builder', 'FROM node:24-alpine']);
  });

  it('builds and runs a TypeScript bot with music on Node 24 slim', () => {
    expect(from({ isTypeScript: true, hasMusic: true })).toEqual(['FROM node:24-slim AS builder', 'FROM node:24-slim']);
  });

  it('builds a Go bot on the newest Go 1', () => {
    expect(from({ type: 'go', packageManager: 'go' })).toEqual(['FROM golang:1-alpine AS builder', 'FROM alpine:latest']);
  });

  it('builds and runs a C# bot on .NET 10', () => {
    expect(from({ type: 'csharp', packageManager: 'dotnet' })).toEqual([
      'FROM mcr.microsoft.com/dotnet/sdk:10.0 AS builder',
      'FROM mcr.microsoft.com/dotnet/runtime:10.0',
    ]);
  });

  it('lets a C# bot that targets an older .NET run on the .NET 10 runtime', () => {
    const text = generateDockerfile(detection({ type: 'csharp', packageManager: 'dotnet' }));
    const runtimeStage = text.slice(text.lastIndexOf('\nFROM ') + 1).split('\n');
    expect(runtimeStage[0]).toBe('FROM mcr.microsoft.com/dotnet/runtime:10.0');
    expect(runtimeStage).toContain('ENV DOTNET_ROLL_FORWARD=Major');
  });

  it('builds a Rust bot on the newest Rust 1, on the Debian release it runs on', () => {
    expect(from({ type: 'rust', packageManager: 'cargo' })).toEqual([
      'FROM rust:1-slim-trixie AS builder',
      'FROM debian:trixie-slim',
    ]);
  });
});
