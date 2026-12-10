package actions

import (
	"fmt"
)

func init() { Register(&PackageRemoveAction{}) }

type PackageRemoveAction struct{}

func (a *PackageRemoveAction) ID() string         { return "package.remove" }
func (a *PackageRemoveAction) Capability() string { return "packages" }

func (a *PackageRemoveAction) Validate(params map[string]interface{}) error {
	packages, ok := params["packages"]
	if !ok {
		return fmt.Errorf("required parameter 'packages' missing")
	}
	// Accept both string and []interface{}. Validation shared with
	// package.install (validPackageName): charset + refusal of a leading '-'.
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

func (a *PackageRemoveAction) Execute(params map[string]interface{}) (interface{}, error) {
	return a.ExecuteRequest("", params)
}

// BUGS-R0 3b — a transient unit (privhelper task pkg-remove), like package.install.
func (a *PackageRemoveAction) ExecuteRequest(rid string, params map[string]interface{}) (interface{}, error) {
	names := packageNamesParam(params)
	o, err := RunTask(rid, a.ID(), "pkg-remove", names)
	if err != nil {
		return nil, err
	}
	return packageAnswer(o, names, false)
}
