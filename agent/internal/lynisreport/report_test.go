package lynisreport

import (
	"reflect"
	"strings"
	"testing"
)

func TestFilter_KeepsOnlyTheFixedKeysVerbatim(t *testing.T) {
	in := strings.Join([]string{
		"# Lynis Report",
		"report_version_major=1",
		"report_datetime_start=2026-12-11 08:00:00",
		"report_datetime_end=2026-12-11 08:03:12",
		"lynis_version=3.0.9",
		"os_fullname=Ubuntu 24.04.1 LTS",
		"hardening_index=63",
		"tests_executed=ACCT-9622|AUTH-9230|",
		"tests_skipped=BOOT-5104|",
		"warning[]=SSH-7408|x|PermitRootLogin (set YES to (FORCED-COMMANDS-ONLY|NO))|-|",
		"suggestion[]=KRNL-6000|One or more sysctl values differ|-|-|",
		"details[]=KRNL-6000|sysctl|desc:;field:kernel.sysrq;prefval:0;value:176;|",
		"vulnerable_package[]=openssl",
		"exception_event[]=x|y|",
		"manual_event[]=z|",
		"firewall_active=1",
		"firewall_empty_ruleset=0",
		"installed_package[]=openssh-server",
		"network_ipv4_address[]=10.0.0.2",
		"hostname=web-1",
		"tests_x$(id)=1",
		"  ",
		"noequal",
		"=novalue",
	}, "\r\n")
	got := Filter([]byte(in))
	want := []string{
		"report_datetime_start=2026-12-11 08:00:00",
		"report_datetime_end=2026-12-11 08:03:12",
		"lynis_version=3.0.9",
		"os_fullname=Ubuntu 24.04.1 LTS",
		"hardening_index=63",
		"tests_executed=ACCT-9622|AUTH-9230|",
		"tests_skipped=BOOT-5104|",
		"warning[]=SSH-7408|x|PermitRootLogin (set YES to (FORCED-COMMANDS-ONLY|NO))|-|",
		"suggestion[]=KRNL-6000|One or more sysctl values differ|-|-|",
		"details[]=KRNL-6000|sysctl|desc:;field:kernel.sysrq;prefval:0;value:176;|",
		"vulnerable_package[]=openssl",
		"exception_event[]=x|y|",
		"manual_event[]=z|",
		"firewall_active=1",
		"firewall_empty_ruleset=0",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
}

func TestFilter_HostDataNeverSent(t *testing.T) {
	for _, k := range []string{"hostname", "network_ipv4_address[]", "installed_package[]", "real_user[]", "home_directory[]", "tests", "tests_", "report_datetime_"} {
		if Keep(k) {
			t.Errorf("%q would be sent", k)
		}
	}
}

func TestFilter_Caps(t *testing.T) {
	long := "warning[]=X-1|" + strings.Repeat("a", maxLineBytes*2)
	if got := Filter([]byte(long)); len(got) != 1 || len(got[0]) != maxLineBytes {
		t.Fatalf("line not capped: %d", len(got[0]))
	}
	many := strings.Repeat("suggestion[]=A-1|t|-|-|\n", maxLines+10)
	if got := Filter([]byte(many)); len(got) != maxLines {
		t.Fatalf("lines not capped: %d", len(got))
	}
}
