package sysenv

import (
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestForceCLocale_InheritedByCommands(t *testing.T) {
	t.Setenv("LC_ALL", "fr_FR.UTF-8")
	t.Setenv("LANG", "fr_FR.UTF-8")
	t.Setenv("LANGUAGE", "fr")
	ForceCLocale()
	out, err := exec.Command("/bin/sh", "-c", `echo "$LC_ALL|$LANG|${LANGUAGE-unset}"`).Output()
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.TrimSpace(string(out)); got != "C.UTF-8|C.UTF-8|unset" {
		t.Fatalf("child env = %q", got)
	}
}

func TestSystemLocaleEnv(t *testing.T) {
	// systemd's file first, then Debian/Ubuntu's
	if !reflect.DeepEqual(LocaleFiles, []string{"/etc/locale.conf", "/etc/default/locale"}) {
		t.Fatalf("default locale files: %v", LocaleFiles)
	}
	dir := t.TempDir()
	conf := filepath.Join(dir, "locale.conf")
	deflt := filepath.Join(dir, "default-locale")
	saved := LocaleFiles
	t.Cleanup(func() { LocaleFiles = saved })
	LocaleFiles = []string{conf, deflt}
	if SystemLocaleEnv() != nil {
		t.Fatal("no file = no locale")
	}
	os.WriteFile(deflt, []byte("# comment\nLANG=\"de_DE.UTF-8\"\n"), 0o644)
	if got := SystemLocaleEnv(); !reflect.DeepEqual(got, []string{"LANG=de_DE.UTF-8"}) {
		t.Fatalf("fallback file: %v", got)
	}
	os.WriteFile(conf, []byte("LANG=fr_FR.UTF-8\nLC_TIME='en_GB.UTF-8'\nPATH=/tmp/evil\nLD_PRELOAD=evil.so\nBASH_ENV=x\nLC_ALL=$(id)\nexport LANGUAGE=fr:en\nLANG=xx\n"), 0o644)
	if got := SystemLocaleEnv(); !reflect.DeepEqual(got, []string{"LANG=fr_FR.UTF-8", "LC_TIME=en_GB.UTF-8", "LANGUAGE=fr:en"}) {
		t.Fatalf("locale.conf first, locale keys and plain values only: %v", got)
	}
}
