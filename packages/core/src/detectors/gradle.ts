import type { Detector, Finding } from './types.js';
import { rangeAt } from './util/position.js';
import { blank, javaFinding } from './util/java-version.js';

export const gradleDetectors: Detector[] = [{
  id: 'gradle', globs: ['**/build.gradle', '**/build.gradle.kts'], examples: ['build.gradle', 'build.gradle.kts'],
  detect(file) {
    const text = blank(blank(file.text, /\/\*[\s\S]*?\*\//g), /\/\/[^\r\n]*/g);
    const out: Finding[] = [];
    for (const m of text.matchAll(/JavaLanguageVersion\.of\(\s*(\d+)\s*\)/g)) {
      out.push(javaFinding('gradle', file, m[1], m.index + m[0].indexOf(m[1]), `${file.path} java toolchain ${m[1]}`));
    }
    for (const m of text.matchAll(/\bsourceCompatibility\b\s*=?\s*(?:JavaVersion\.VERSION_(\d+(?:_\d+)?)|['"](\d+(?:\.\d+)?)['"]|(\d+(?:\.\d+)?))/g)) {
      const raw = (m[1] ?? m[2] ?? m[3])!;
      out.push(javaFinding('gradle', file, raw, m.index + m[0].lastIndexOf(raw), `${file.path} sourceCompatibility ${raw}`));
    }
    for (const m of text.matchAll(/\bid\s*\(?\s*["']org\.springframework\.boot["']\s*\)?\s*version\s*\(?\s*["']([^"']+)["']/g)) {
      const start = m.index + m[0].lastIndexOf(m[1]);
      out.push({
        detector: 'gradle', ecosystem: 'maven', name: 'org.springframework.boot/spring-boot', rawVersion: m[1], version: m[1], source: 'lock',
        file: file.path, range: rangeAt(file.text, start, start + m[1].length), context: `${file.path} plugin org.springframework.boot ${m[1]}`,
      });
    }
    for (const m of text.matchAll(/\b(kotlin\s*\(\s*["']jvm["']\s*\)|id\s*\(?\s*["']org\.jetbrains\.kotlin\.[\w.-]+["']\s*\)?)\s*version\s*\(?\s*["']([^"']+)["']/g)) {
      const start = m.index + m[0].lastIndexOf(m[2]!);
      out.push({
        detector: 'gradle', ecosystem: 'runtime', name: 'kotlin', product: 'kotlin', rawVersion: m[2]!, version: m[2]!, source: 'range',
        file: file.path, range: rangeAt(file.text, start, start + m[2]!.length), context: `${file.path} plugin ${m[1]!.replace(/\s+/g, ' ')} ${m[2]}`,
      });
    }
    return out;
  },
}];
