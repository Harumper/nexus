// Package sysenv — UPD-2c: the locale of the commands the agent (and its
// privhelper, same binary) runs. systemd gives services the machine's LANG
// (/etc/locale.conf): on a French host apt, ufw, dpkg… answered in French and
// the parsers (written for the C locale) misread them. C.UTF-8: C's messages
// and formats, UTF-8 bytes kept (package descriptions, file names).
//
// Set once, at the start of main, before anything runs: every exec.Command
// without its own Env inherits it; the commands that set their Env (apt,
// transient tasks) use Locale too. ONE exception: a user script
// (script.execute) runs with the SYSTEM's locale (SystemLocaleEnv) — it is
// the operator's code, not something the agent parses.
package sysenv

import (
	"bufio"
	"os"
	"regexp"
	"strings"
)

// Locale — the locale of every command whose output the agent reads.
const Locale = "C.UTF-8"

// ForceCLocale sets LC_ALL and LANG to Locale and drops LANGUAGE (gettext's
// override) in the process environment.
func ForceCLocale() {
	_ = os.Setenv("LC_ALL", Locale)
	_ = os.Setenv("LANG", Locale)
	_ = os.Unsetenv("LANGUAGE")
}

// LocaleFiles — where the system's locale is configured (systemd, then
// Debian/Ubuntu's own file); a variable for the tests.
var LocaleFiles = []string{"/etc/locale.conf", "/etc/default/locale"}

var (
	localeKeyRe = regexp.MustCompile(`^(LANG|LANGUAGE|LC_[A-Z_]+)$`)
	localeValRe = regexp.MustCompile(`^[A-Za-z0-9_.@:+-]{1,64}$`)
)

// SystemLocaleEnv — the system's locale variables (KEY=value), read from the
// first LocaleFiles entry that exists; only locale keys, plain values (quotes
// stripped), anything else ignored. Empty = no system locale configured (the
// command then gets the POSIX default).
func SystemLocaleEnv() []string {
	for _, p := range LocaleFiles {
		f, err := os.Open(p)
		if err != nil {
			continue
		}
		var env []string
		seen := map[string]bool{}
		sc := bufio.NewScanner(f)
		for sc.Scan() {
			line := strings.TrimSpace(sc.Text())
			line = strings.TrimPrefix(line, "export ")
			k, v, ok := strings.Cut(line, "=")
			if !ok || strings.HasPrefix(line, "#") {
				continue
			}
			k, v = strings.TrimSpace(k), strings.Trim(strings.TrimSpace(v), `"'`)
			if localeKeyRe.MatchString(k) && localeValRe.MatchString(v) && !seen[k] {
				seen[k] = true
				env = append(env, k+"="+v)
			}
		}
		f.Close()
		return env
	}
	return nil
}
