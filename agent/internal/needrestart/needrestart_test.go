package needrestart

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestParse(t *testing.T) {
	out := []byte("NEEDRESTART-VER: 3.6\nNEEDRESTART-KCUR: 6.8.0-31-generic\nNEEDRESTART-KEXP: 6.8.0-35-generic\nNEEDRESTART-KSTA: 3\n" +
		"NEEDRESTART-SVC: ssh.service\nNEEDRESTART-SVC: cron.service\nNEEDRESTART-SVC: cron.service\nNEEDRESTART-CONT: x\nNEEDRESTART-SESS: alice @ session #3\n")
	s := Parse(out)
	if !reflect.DeepEqual(s.Services, []string{"cron.service", "ssh.service"}) || !s.Kernel || s.KernelRunning != "6.8.0-31-generic" || s.KernelExpected != "6.8.0-35-generic" {
		t.Fatalf("%+v", s)
	}
	for ksta, want := range map[string]bool{"0": false, "1": false, "2": true, "3": true, "x": false} {
		if got := Parse([]byte("NEEDRESTART-KSTA: " + ksta + "\n")).Kernel; got != want {
			t.Errorf("KSTA %s: %v", ksta, got)
		}
	}
	if s := Parse(nil); s.Services == nil || len(s.Services) != 0 || s.Kernel {
		t.Fatalf("empty: %+v", s)
	}
}

func TestDeferReason(t *testing.T) {
	want := map[string]string{
		"cron.service": "", "nginx.service": "", "postgresql@16-main.service": "", "unattended-upgrades.service": "", "rsyslog.service": "",
		"nexus-agent.service": ReasonProtected, "ssh.service": ReasonProtected, "sshd.service": ReasonProtected,
		"dbus.service": ReasonSystem, "dbus-broker.service": ReasonSystem, "systemd-logind.service": ReasonSystem, "systemd-journald.service": ReasonSystem,
		"getty@tty1.service": ReasonSystem, "user@1000.service": ReasonSystem, "nexus-task-req_0123.service": ReasonSystem,
		"systemd-manager": ReasonSystem, "ssh.socket": ReasonSystem, "session-3.scope": ReasonSystem, "-x.service": ReasonSystem,
		"networkd-dispatcher.service": ReasonNetwork, "NetworkManager.service": ReasonNetwork, "wpa_supplicant.service": ReasonNetwork, "wg-quick@wg0.service": ReasonNetwork,
		"docker.service": ReasonContainers, "containerd.service": ReasonContainers, "libvirtd.service": ReasonContainers,
		"gdm3.service": ReasonDesktop, "lightdm.service": ReasonDesktop,
	}
	for u, r := range want {
		if got := DeferReason(u); got != r {
			t.Errorf("%s: %q, want %q", u, got, r)
		}
	}
	rs, df := Classify([]string{"cron.service", "dbus.service", "nexus-agent.service"})
	if !reflect.DeepEqual(rs, []string{"cron.service"}) || !reflect.DeepEqual(df, []Deferred{{"dbus.service", ReasonSystem}, {"nexus-agent.service", ReasonProtected}}) {
		t.Fatalf("%v %v", rs, df)
	}
}

func TestReadOnlyThisBoot(t *testing.T) {
	dir := t.TempDir()
	saved := BootIDFile
	BootIDFile = filepath.Join(dir, "boot_id")
	t.Cleanup(func() { BootIDFile = saved })
	os.WriteFile(BootIDFile, []byte("boot-b\n"), 0o644)
	p := filepath.Join(dir, "state.json")
	os.WriteFile(p, []byte(`{"boot_id":"boot-a","services":["cron.service"],"kernel":true}`), 0o640)
	if s, err := Read(p); err != nil || s != nil {
		t.Fatalf("another boot's state must be ignored: %+v %v", s, err)
	}
	os.WriteFile(p, []byte(`{"boot_id":"boot-b","services":["cron.service"],"deferred":[{"unit":"dbus.service","reason":"system"}]}`), 0o640)
	s, err := Read(p)
	if err != nil || s == nil || !s.RebootNeeded() || s.Services[0] != "cron.service" {
		t.Fatalf("%+v %v", s, err)
	}
	if (&State{}).RebootNeeded() || !(&State{Kernel: true}).RebootNeeded() {
		t.Fatal("RebootNeeded")
	}
	os.Remove(p)
	os.Symlink(BootIDFile, p)
	if _, err := Read(p); err == nil {
		t.Fatal("a link is never followed")
	}
	os.Remove(p)
	os.Mkdir(p, 0o700)
	if _, err := Read(p); err == nil {
		t.Fatal("a directory is not a state")
	}
}
