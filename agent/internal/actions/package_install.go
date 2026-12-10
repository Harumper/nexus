package actions

import (
	"fmt"
)

func init() { Register(&PackageInstallAction{}) }

type PackageInstallAction struct{}

func (a *PackageInstallAction) ID() string         { return "package.install" }
func (a *PackageInstallAction) Capability() string { return "packages" }

// validPackageName validates an apt package name. Restricted charset + refusal of
// a leading '-' (otherwise "-oDPkg::Pre-Invoke::=<cmd>" would pass to apt-get: only
// the sudoers NOEXEC tag prevented it, which violated the "barrier on the Go side" rule).
// Shared by package.install AND package.remove.
func validPackageName(name string) error {
	if name == "" {
		return fmt.Errorf("invalid package name")
	}
	if name[0] == '-' {
		return fmt.Errorf("invalid package name (option-like): %s", name)
	}
	for _, c := range name {
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '.' || c == '+' || c == ':') {
			return fmt.Errorf("invalid character in package name: %c", c)
		}
	}
	return nil
}

func (a *PackageInstallAction) Validate(params map[string]interface{}) error {
	packages, ok := params["packages"]
	if !ok {
		return fmt.Errorf("required parameter 'packages' missing")
	}
	// Accept both string and []interface{}
	switch v := packages.(type) {
	case string:
		if err := validPackageName(v); err != nil {
			return err
		}
	case []interface{}:
		if len(v) == 0 {
			return fmt.Errorf("packages list cannot be empty")
		}
		for _, p := range v {
			name, ok := p.(string)
			if !ok {
				return fmt.Errorf("invalid package name")
			}
			if err := validPackageName(name); err != nil {
				return err
			}
		}
	default:
		return fmt.Errorf("'packages' must be a string or array of strings")
	}
	return nil
}

func (a *PackageInstallAction) Execute(params map[string]interface{}) (interface{}, error) {
	return a.ExecuteRequest("", params)
}

// packageNamesParam: the validated `packages` param (string or list).
func packageNamesParam(params map[string]interface{}) []string {
	var names []string
	switch v := params["packages"].(type) {
	case string:
		names = []string{v}
	case []interface{}:
		for _, p := range v {
			if s, ok := p.(string); ok {
				names = append(names, s)
			}
		}
	}
	return names
}

// BUGS-R0 3b — a transient unit (privhelper task pkg-install: names re-validated
// there, fixed argv, --force-confdef/confold); success = apt's real outcome.
func (a *PackageInstallAction) ExecuteRequest(rid string, params map[string]interface{}) (interface{}, error) {
	names := packageNamesParam(params)
	o, err := RunTask(rid, a.ID(), "pkg-install", names)
	if err != nil {
		return nil, err
	}
	return packageAnswer(o, names, true)
}
