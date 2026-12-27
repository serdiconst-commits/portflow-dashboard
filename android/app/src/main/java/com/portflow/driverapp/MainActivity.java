package com.portflow.driverapp;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(DriverStorePlugin.class);
        super.onCreate(savedInstanceState);
    }
}
