#!/usr/bin/env bash
# Captures every shot, 3 browsers at a time, into frames/<shot>/
cd "$(dirname "$0")"
printf '%s\n' starve_p qnx_crash solar_p starve_u solar_u hero qnx_hang | \
  xargs -P 3 -I{} sh -c 'node capture.js {} frames/{} > log_{}.txt 2>&1; echo "{} done $(date +%T)"'
